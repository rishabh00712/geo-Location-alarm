import React, { useEffect, useRef, useState } from 'react';
import {
  View, TextInput, Text, TouchableOpacity, StyleSheet, Keyboard, Modal, ScrollView,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Coord } from './MapPicker';

type Place = { id: string; name: string; lat: number; lon: number; picked?: boolean };
type NamedPlace = { id: string; nick: string; target: string; lat: number; lon: number };
type Props = { onSelect: (c: Coord, name: string) => void; near?: Coord | null };

const CACHE_KEY = 'place_cache';
const SEARCH_KEY = 'search_history_v1';
const NAMES_KEY = 'named_places_v1';
const MAX_CACHE = 300;
const MAX_SEARCH = 30; // saved
const SHOW_SEARCH = 5; // shown
const UA = 'GeoAlarm/1.0 (rishabhgarai33@gmail.com)';
const BROWSER_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

// 1) Paste your Geoapify key between the quotes
const GEOAPIFY_KEY = process.env.EXPO_PUBLIC_GEOAPIFY_KEY ?? '';
// 2) true = search results only from India
const ONLY_INDIA = true;

const mkId = (lat: number, lon: number) => `${lat.toFixed(4)},${lon.toFixed(4)}`;

// Rough box around India, used for Photon and the phone geocoder
const inIndia = (lat: number, lon: number) =>
  lat >= 6 && lat <= 37.6 && lon >= 68 && lon <= 97.5;

async function fetchJson(url: string, headers: Record<string, string>, ms: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error('http ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Pasted coordinates and Google Maps links ---------- */

// Accepts: 26.1445, 91.7362 | 26.1445 91.7362 | (26.1445, 91.7362)
//          26.1445° N, 91.7362° E | lat: 26.1445 lng: 91.7362
// If lat/lon are typed the wrong way round, they are swapped automatically.
const COORD_RE =
  /^\s*(-?\d{1,3}(?:\.\d+)?)\s*([NSns])?\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*([EWew])?\s*$/;

function parseCoords(text: string): Place | null {
  const t = text
    .trim()
    .replace(/[()\[\]]/g, ' ')
    .replace(/[°º˚]/g, ' ')
    .replace(/[−–—]/g, '-')
    .replace(/;/g, ',')
    .replace(/\b(latitude|longitude|lat|lng|lon|long)\b\s*[:=]?/gi, ' ')
    .replace(/\s+/g, ' ');
  const m = t.match(COORD_RE);
  if (!m) return null;
  let lat = parseFloat(m[1]);
  let lon = parseFloat(m[3]);
  if (m[2] && m[2].toUpperCase() === 'S') lat = -Math.abs(lat);
  if (m[4] && m[4].toUpperCase() === 'W') lon = -Math.abs(lon);
  // written as "lon, lat" -> swap
  if ((Math.abs(lat) > 90 && Math.abs(lon) <= 90) || (!inIndia(lat, lon) && inIndia(lon, lat))) {
    const x = lat; lat = lon; lon = x;
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return {
    id: mkId(lat, lon),
    name: `Pinned location (${lat.toFixed(5)}, ${lon.toFixed(5)})`,
    lat,
    lon,
  };
}

const isLinkText = (t: string) =>
  /^https?:\/\//i.test(t) || /(goo\.gl|maps\.app|google\.[a-z.]+\/maps)/i.test(t);

function coordsFromUrl(url: string): Place | null {
  let u = url;
  try { u = decodeURIComponent(url); } catch {}
  const patterns = [
    /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
    /@(-?\d+\.\d+),(-?\d+\.\d+)/,
    /[?&](?:q|ll|query|destination|center)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/,
  ];
  for (const re of patterns) {
    const m = u.match(re);
    if (!m) continue;
    const lat = parseFloat(m[1]);
    const lon = parseFloat(m[2]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const nm = u.match(/\/place\/([^/@?]+)/);
    let name = 'Pinned location';
    if (nm) {
      try { name = decodeURIComponent(nm[1]).replace(/\+/g, ' '); } catch { name = nm[1].replace(/\+/g, ' '); }
    }
    return { id: mkId(lat, lon), name, lat, lon };
  }
  return null;
}

async function resolveLink(url: string): Promise<Place | null> {
  const direct = coordsFromUrl(url);
  if (direct) return direct;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en' },
      signal: ctrl.signal,
    });
    const fromFinal = coordsFromUrl(res.url || '');
    if (fromFinal) return fromFinal;
    const html = await res.text();
    return coordsFromUrl(html.slice(0, 400000));
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Text search (India only) ---------- */

function variants(q: string): string[] {
  const out: string[] = [q];
  const joined = q.replace(/\bview\s+point\b/gi, 'viewpoint');
  if (joined !== q) out.push(joined);
  const split = q.replace(/\bviewpoint\b/gi, 'view point');
  if (split !== q) out.push(split);
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length > 2) {
    out.push(words.slice(1).join(' '));
    out.push(words.slice(0, -1).join(' '));
  }
  return Array.from(new Set(out)).slice(0, 4);
}

async function searchGeoapify(q: string, near?: Coord | null): Promise<Place[]> {
  if (!GEOAPIFY_KEY) return [];
  const bias = near ? `&bias=proximity:${near.longitude},${near.latitude}` : '';
  const filter = ONLY_INDIA ? '&filter=countrycode:in' : '';
  const data = await fetchJson(
    `https://api.geoapify.com/v1/geocode/autocomplete?text=${encodeURIComponent(q)}` +
      `&limit=8&lang=en&format=json${bias}${filter}&apiKey=${GEOAPIFY_KEY}`,
    {},
    8000
  );
  const res = data?.results;
  if (!Array.isArray(res)) throw new Error('bad data');
  return res
    .filter((r: any) => typeof r.lat === 'number' && typeof r.lon === 'number')
    .map((r: any) => ({
      id: mkId(r.lat, r.lon),
      name: r.formatted || r.name || 'Unnamed place',
      lat: r.lat,
      lon: r.lon,
    }));
}

// Coordinates -> real place name (so a pasted x,y shows the exact place)
async function reverseName(lat: number, lon: number): Promise<string | null> {
  try {
    if (GEOAPIFY_KEY) {
      const d = await fetchJson(
        `https://api.geoapify.com/v1/geocode/reverse?lat=${lat}&lon=${lon}&format=json&lang=en&apiKey=${GEOAPIFY_KEY}`,
        {}, 5000
      );
      const f = d?.results?.[0]?.formatted;
      if (f) return String(f);
    }
  } catch {}
  try {
    const d = await fetchJson(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`,
      { 'Accept-Language': 'en', 'User-Agent': UA }, 5000
    );
    if (d?.display_name) return String(d.display_name);
  } catch {}
  return null;
}

async function searchNominatim(q: string): Promise<Place[]> {
  const country = ONLY_INDIA ? '&countrycodes=in' : '';
  const data = await fetchJson(
    `https://nominatim.openstreetmap.org/search?format=json&limit=6${country}&q=${encodeURIComponent(q)}`,
    { 'Accept-Language': 'en', 'User-Agent': UA },
    8000
  );
  if (!Array.isArray(data)) throw new Error('bad data');
  return data.map((r: any) => ({
    id: mkId(parseFloat(r.lat), parseFloat(r.lon)),
    name: r.display_name,
    lat: parseFloat(r.lat),
    lon: parseFloat(r.lon),
  }));
}

async function searchPhoton(q: string, near?: Coord | null): Promise<Place[]> {
  const bias = near ? `&lat=${near.latitude}&lon=${near.longitude}` : '';
  const box = ONLY_INDIA ? '&bbox=68.1,6.7,97.5,37.1' : '';
  const data = await fetchJson(
    `https://photon.komoot.io/api/?limit=8&lang=en&q=${encodeURIComponent(q)}${bias}${box}`,
    { 'User-Agent': UA },
    8000
  );
  const feats = data?.features;
  if (!Array.isArray(feats)) throw new Error('bad data');
  return feats
    .filter((f: any) => f?.geometry?.coordinates)
    .filter((f: any) => !ONLY_INDIA || !f.properties?.countrycode || f.properties.countrycode === 'IN')
    .map((f: any) => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const parts = [p.name, p.street, p.district, p.city, p.state, p.country].filter(Boolean);
      const name = parts.filter((x: string, i: number) => parts.indexOf(x) === i).join(', ');
      return { id: mkId(lat, lon), name: name || 'Unnamed place', lat, lon };
    });
}

async function searchDevice(q: string): Promise<Place[]> {
  const res = await Promise.race([
    Location.geocodeAsync(q),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
  ]);
  return res
    .filter((r) => !ONLY_INDIA || inIndia(r.latitude, r.longitude))
    .slice(0, 3)
    .map((r) => ({
      id: mkId(r.latitude, r.longitude),
      name: q,
      lat: r.latitude,
      lon: r.longitude,
    }));
}

async function runAll(text: string, near?: Coord | null) {
  const names = ['Geoapify', 'Nominatim', 'Photon'];
  const results = await Promise.allSettled([
    searchGeoapify(text, near),
    searchNominatim(text),
    searchPhoton(text, near),
  ]);
  const merged: Place[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      for (const p of r.value) {
        if (!merged.some((m) => m.id === p.id)) merged.push(p);
      }
    } else if (!(i === 0 && !GEOAPIFY_KEY)) {
      errors.push(`${names[i]}: ${String(r.reason?.message || r.reason)}`);
    }
  });
  return { merged, errors };
}

type Found = { places: Place[]; errors: string[]; exact: boolean };

// One function for everything: coordinates, Google Maps link, or a name
async function searchAny(text: string, near?: Coord | null): Promise<Found> {
  const t = text.trim();

  const c = parseCoords(t);
  if (c) return { places: [c], errors: [], exact: true };

  if (isLinkText(t)) {
    let p: Place | null = null;
    try { p = await resolveLink(t); } catch {}
    return { places: p ? [p] : [], errors: [], exact: true };
  }

  let { merged, errors } = await runAll(t, near);

  if (merged.length === 0 && errors.length < 3) {
    for (const v of variants(t).slice(1)) {
      const r = await runAll(v, near);
      if (r.merged.length > 0) {
        merged = r.merged;
        break;
      }
    }
  }

  if (merged.length === 0) {
    try {
      const d = await searchDevice(t);
      for (const p of d) merged.push(p);
    } catch (e: any) {
      errors.push(`Phone: ${String(e?.message || e)}`);
    }
  }
  return { places: merged.slice(0, 8), errors, exact: false };
}

export default function SearchBar({ onSelect, near }: Props) {
  const insets = useSafeAreaInsets();
  const inputRef = useRef<any>(null);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [cache, setCache] = useState<Place[]>([]);
  const [online, setOnline] = useState<Place[]>([]);
  const [failed, setFailed] = useState(false);
  const [errText, setErrText] = useState('');
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);

  const [searchHist, setSearchHist] = useState<Place[]>([]);
  const [names, setNames] = useState<NamedPlace[]>([]);
  const [showNames, setShowNames] = useState(false);
  const [nickInput, setNickInput] = useState('');
  const [targetInput, setTargetInput] = useState('');
  const [finding, setFinding] = useState(false);
  const [findResults, setFindResults] = useState<Place[]>([]);
  const [findMsg, setFindMsg] = useState('');
  // "Are you sure?" box for saving / deleting a saved name (button waits 1 second)
  const [sure, setSure] = useState<
    { kind: 'save' | 'delete'; label: string; place?: Place; id?: string; loading: boolean } | null
  >(null);
  const sureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cacheRef = useRef<Place[]>([]);
  const histRef = useRef<Place[]>([]);
  const namesRef = useRef<NamedPlace[]>([]);
  const selectedRef = useRef('');
  const nearRef = useRef<Coord | null | undefined>(near);
  nearRef.current = near;

  const saveCache = (list: Place[]) => {
    const trimmed = list.slice(0, MAX_CACHE);
    cacheRef.current = trimmed;
    setCache(trimmed);
    AsyncStorage.setItem(CACHE_KEY, JSON.stringify(trimmed)).catch(() => {});
  };

  const remember = (places: Place[]) => {
    const list = [...cacheRef.current];
    for (const p of places) {
      const i = list.findIndex((x) => x.id === p.id);
      if (i >= 0) list[i] = { ...list[i], name: p.name };
      else list.push(p);
    }
    saveCache(list);
  };

  // Search history: saves up to 30, shows the newest 5
  const saveSearchHist = (list: Place[]) => {
    const trimmed = list.slice(0, MAX_SEARCH);
    histRef.current = trimmed;
    setSearchHist(trimmed);
    AsyncStorage.setItem(SEARCH_KEY, JSON.stringify(trimmed)).catch(() => {});
  };
  const addSearch = (p: Place) => {
    const item: Place = { id: p.id, name: p.name, lat: p.lat, lon: p.lon };
    saveSearchHist([item, ...histRef.current.filter((x) => x.id !== p.id)]);
  };
  const removeSearch = (id: string) => {
    saveSearchHist(histRef.current.filter((x) => x.id !== id));
  };

  // My place names
  const saveNames = (list: NamedPlace[]) => {
    namesRef.current = list;
    setNames(list);
    AsyncStorage.setItem(NAMES_KEY, JSON.stringify(list)).catch(() => {});
  };

  useEffect(() => {
    (async () => {
      try {
        const c = await AsyncStorage.getItem(CACHE_KEY);
        const list: Place[] = c ? JSON.parse(c) : [];
        cacheRef.current = list;
        setCache(list);
        const h = await AsyncStorage.getItem(SEARCH_KEY);
        if (h) { histRef.current = JSON.parse(h); setSearchHist(histRef.current); }
        const n = await AsyncStorage.getItem(NAMES_KEY);
        if (n) { namesRef.current = JSON.parse(n); setNames(namesRef.current); }
      } catch {}
    })();
  }, []);

  const raw = query.trim();
  const q = raw.toLowerCase();
  const isLink = isLinkText(raw);

  useEffect(() => {
    if (q.length < 2 || q === selectedRef.current) {
      setOnline([]);
      setFailed(false);
      setErrText('');
      setLoading(false);
      setSearched(false);
      return;
    }

    const direct = parseCoords(raw);
    if (direct) {
      setOnline([direct]);
      setFailed(false);
      setErrText('');
      setLoading(false);
      setSearched(true);
      // look up the real place name for these coordinates
      let stop = false;
      const t = setTimeout(async () => {
        const nm = await reverseName(direct.lat, direct.lon);
        if (stop || !nm) return;
        setOnline([{ ...direct, name: `${nm} (${direct.lat.toFixed(5)}, ${direct.lon.toFixed(5)})` }]);
      }, 500);
      return () => { stop = true; clearTimeout(t); };
    }

    let cancelled = false;
    setLoading(true);
    setSearched(false);

    const timer = setTimeout(async () => {
      const r = await searchAny(raw, nearRef.current);
      if (cancelled) return;
      setOnline(r.places);
      setFailed(r.places.length === 0 && r.errors.length > 0);
      setErrText(r.errors.join(' | '));
      if (r.places.length > 0 && !r.exact) remember(r.places);
      setSearched(true);
      setLoading(false);
    }, 600);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q]);

  const tokens = q.split(/\s+/).filter(Boolean);

  const nameMatches: Place[] =
    q.length === 0 || isLink
      ? []
      : names
          .filter((n) => tokens.every((t) => n.nick.toLowerCase().includes(t)))
          .slice(0, 4)
          .map((n) => ({ id: 'alias:' + n.id, name: n.nick, lat: n.lat, lon: n.lon }));

  const local =
    q.length === 0 || isLink
      ? []
      : cache
          .filter((p) => !ONLY_INDIA || inIndia(p.lat, p.lon))
          .filter((p) => tokens.every((t) => p.name.toLowerCase().includes(t)))
          .slice(0, 5);

  const shown =
    q.length === 0
      ? []
      : [...online, ...local.filter((l) => !online.some((o) => o.id === l.id))].slice(0, 8);

  const recent = searchHist.slice(0, SHOW_SEARCH);

  const select = (p: Place) => {
    Keyboard.dismiss();
    setFocused(false);
    selectedRef.current = p.name.trim().toLowerCase();
    setQuery(p.name);
    addSearch(p);
    onSelect({ latitude: p.lat, longitude: p.lon }, p.name);
  };

  // Keyboard "search" button: open the first result (works for pasted coordinates too)
  const submitFirst = () => {
    const direct = parseCoords(raw);
    const first = direct || nameMatches[0] || shown[0];
    if (first) select(first);
  };

  const clearAll = () => {
    selectedRef.current = '';
    setQuery('');
    setOnline([]);
    setSearched(false);
    inputRef.current?.focus();
  };

  // ---- "My place names" window ----
  const findForName = async () => {
    const nick = nickInput.trim();
    const target = targetInput.trim();
    if (!nick) { setFindMsg('Type your own name first.'); return; }
    if (target.length < 2) { setFindMsg('Type the Google Maps name, a link, or coordinates.'); return; }
    setFinding(true);
    setFindMsg('');
    setFindResults([]);
    const r = await searchAny(target, nearRef.current);
    // coordinates only: look up the real place name so the user can check it
    if (r.exact && r.places.length === 1 && r.places[0].name.startsWith('Pinned location')) {
      const p0 = r.places[0];
      const nm = await reverseName(p0.lat, p0.lon);
      if (nm) r.places[0] = { ...p0, name: `${nm} (${p0.lat.toFixed(5)}, ${p0.lon.toFixed(5)})` };
    }
    setFinding(false);
    if (r.places.length === 0) {
      setFindMsg(
        r.errors.length > 0
          ? 'Search failed. Check your internet and try again.'
          : 'Nothing found. Try another name, a Google Maps link, or coordinates.'
      );
      return;
    }
    // always show what was found first; the user taps the right one
    setFindResults(r.places.slice(0, 6));
    setFindMsg('Tap the correct place to save it.');
  };

  const openSure = (x: { kind: 'save' | 'delete'; label: string; place?: Place; id?: string }) => {
    if (sureTimer.current) clearTimeout(sureTimer.current);
    setSure({ ...x, loading: true });
    sureTimer.current = setTimeout(() => {
      setSure((c) => (c ? { ...c, loading: false } : c));
    }, 1000);
  };
  const closeSure = () => {
    if (sureTimer.current) clearTimeout(sureTimer.current);
    setSure(null);
  };
  const sureOk = () => {
    if (!sure) return;
    const c = sure;
    closeSure();
    if (c.kind === 'save' && c.place) saveName(c.place);
    if (c.kind === 'delete' && c.id) removeName(c.id);
  };

  const saveName = (p: Place) => {
    const item: NamedPlace = {
      id: String(Date.now()),
      nick: nickInput.trim(),
      target: targetInput.trim(),
      lat: p.lat,
      lon: p.lon,
    };
    saveNames([item, ...namesRef.current]);
    setNickInput('');
    setTargetInput('');
    setFindResults([]);
    setFindMsg('Saved. Search this name any time to find the place.');
  };

  const removeName = (id: string) => saveNames(namesRef.current.filter((n) => n.id !== id));

  const showEmptyMsg =
    focused && searched && !failed && shown.length === 0 && nameMatches.length === 0;

  return (
    <View style={s.wrap}>
      <View style={s.inputRow}>
        <TextInput
          ref={inputRef}
          style={s.input}
          placeholder="Search a place or paste a link..."
          placeholderTextColor="#888"
          value={query}
          onChangeText={(t) => { selectedRef.current = ''; setQuery(t); }}
          returnKeyType="search"
          onSubmitEditing={submitFirst}
          autoCorrect={false}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 250)}
        />
        {query.length > 0 && (
          <TouchableOpacity style={s.iconBtn} onPress={clearAll} hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}>
            <Text style={s.xText}>✕</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={s.iconBtn} onPress={() => { setFindMsg(''); setShowNames(true); }} hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}>
          <Text style={s.starText}>★</Text>
        </TouchableOpacity>
      </View>

      {focused && q.length === 0 && (
        <>
          <Text style={s.hint}>{recent.length > 0 ? 'Recent searches' : 'No recent searches'}</Text>
          {recent.map((p) => (
            <View key={p.id} style={s.histRow}>
              <TouchableOpacity style={s.histMain} onPress={() => select(p)}>
                <Text numberOfLines={2} style={s.itemText}>{p.name}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.iconBtn} onPress={() => removeSearch(p.id)} hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}>
                <Text style={s.xText}>✕</Text>
              </TouchableOpacity>
            </View>
          ))}
        </>
      )}

      {focused && q.length > 0 && (failed || loading) && (
        <Text style={s.hint}>{failed ? 'Search failed. Showing saved places' : 'Searching...'}</Text>
      )}
      {focused && failed && !!errText && <Text style={s.err}>{errText}</Text>}

      {focused &&
        nameMatches.map((p) => (
          <TouchableOpacity key={p.id} style={[s.item, s.nameItem]} onPress={() => select(p)}>
            <Text numberOfLines={2} style={s.itemText}>★  {p.name}</Text>
          </TouchableOpacity>
        ))}
      {focused &&
        shown.map((p) => (
          <TouchableOpacity key={p.id} style={s.item} onPress={() => select(p)}>
            <Text numberOfLines={2} style={s.itemText}>{p.name}</Text>
          </TouchableOpacity>
        ))}
      {showEmptyMsg && (
        <Text style={s.empty}>
          {isLink
            ? 'Could not read this link. Paste the coordinates instead, for example 26.1445, 91.7362.'
            : 'Place not found. Try adding the city name, paste a Google Maps link, or tap it on the map.'}
        </Text>
      )}

      <Modal visible={showNames} animationType="slide" onRequestClose={() => { closeSure(); setShowNames(false); }}>
        <View style={{ flex: 1 }}>
        <ScrollView
          style={s.mWrap}
          contentContainerStyle={{ padding: 16, paddingTop: insets.top + 12, paddingBottom: insets.bottom + 24 }}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={s.mTitle}>My place names</Text>
          <Text style={s.mSub}>
            Give a place your own name. Type a place name, link or coordinates and tap Find, then tap the correct place and confirm to save it.
          </Text>

          <TextInput
            style={s.mInput}
            placeholder="My name, e.g. PWC Magnacon Office"
            placeholderTextColor="#888"
            value={nickInput}
            onChangeText={setNickInput}
          />
          <TextInput
            style={s.mInput}
            placeholder="Google Maps name, link or coordinates, e.g. Infinity Benchmark"
            placeholderTextColor="#888"
            value={targetInput}
            onChangeText={setTargetInput}
          />
          <TouchableOpacity style={[s.mBtn, finding && { opacity: 0.5 }]} disabled={finding} onPress={findForName}>
            <Text style={s.mBtnText}>{finding ? 'Finding...' : 'Find'}</Text>
          </TouchableOpacity>
          {!!findMsg && <Text style={s.mMsg}>{findMsg}</Text>}
          {findResults.map((p) => (
            <TouchableOpacity
              key={p.id}
              style={s.item}
              onPress={() => openSure({ kind: 'save', label: `${nickInput.trim()}  →  ${p.name}`, place: p })}
            >
              <Text numberOfLines={3} style={s.itemText}>{p.name}</Text>
            </TouchableOpacity>
          ))}

          <Text style={s.mHead}>Saved names ({names.length})</Text>
          {names.length === 0 && <Text style={s.empty}>No saved names yet.</Text>}
          {names.map((n) => (
            <View key={n.id} style={s.histRow}>
              <View style={s.histMain}>
                <Text numberOfLines={1} style={s.nickText}>{n.nick}</Text>
                <Text numberOfLines={2} style={s.targetText}>{n.target}</Text>
              </View>
              <TouchableOpacity style={s.iconBtn} onPress={() => openSure({ kind: 'delete', label: n.nick, id: n.id })} hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}>
                <Text style={s.xText}>✕</Text>
              </TouchableOpacity>
            </View>
          ))}

          <TouchableOpacity style={[s.mBtn, { backgroundColor: '#f1f3f4', marginTop: 20 }]} onPress={() => setShowNames(false)}>
            <Text style={[s.mBtnText, { color: '#333' }]}>Close</Text>
          </TouchableOpacity>
        </ScrollView>

        {sure && (
          <View style={s.sureOverlay}>
            <View style={s.sureCard}>
              <Text style={s.sureTitle}>
                {sure.kind === 'save' ? 'Save this place?' : 'Delete this name?'}
              </Text>
              <Text style={s.sureText}>{sure.label}</Text>
              <View style={s.sureBtns}>
                <TouchableOpacity style={[s.sureBtn, { backgroundColor: '#f1f3f4' }]} onPress={closeSure}>
                  <Text style={[s.mBtnText, { color: '#333' }]}>No</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    s.sureBtn,
                    { backgroundColor: sure.kind === 'delete' ? '#d93025' : '#1a73e8' },
                    sure.loading && { opacity: 0.5 },
                  ]}
                  disabled={sure.loading}
                  onPress={sureOk}
                >
                  <Text style={s.mBtnText}>
                    {sure.loading ? 'Please wait...' : sure.kind === 'save' ? 'Yes, save' : 'Yes, delete'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}
        </View>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { backgroundColor: '#fff', borderRadius: 14, elevation: 6, overflow: 'hidden' },
  inputRow: { flexDirection: 'row', alignItems: 'center' },
  input: { flex: 1, paddingHorizontal: 16, paddingVertical: 12, fontSize: 16, color: '#000' },
  iconBtn: { paddingHorizontal: 12, paddingVertical: 8 },
  xText: { fontSize: 18, color: '#777' },
  starText: { fontSize: 20, color: '#f9ab00' },
  hint: { paddingHorizontal: 16, paddingBottom: 6, fontSize: 12, color: '#888' },
  err: { paddingHorizontal: 16, paddingBottom: 8, fontSize: 11, color: '#d93025' },
  item: { paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: 1, borderTopColor: '#eee' },
  nameItem: { backgroundColor: '#fffbea' },
  itemText: { color: '#222' },
  histRow: { flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderTopColor: '#eee' },
  histMain: { flex: 1, paddingHorizontal: 16, paddingVertical: 12 },
  empty: { padding: 16, color: '#888', fontSize: 13 },
  mWrap: { flex: 1, backgroundColor: '#fff' },
  mTitle: { fontSize: 22, fontWeight: 'bold', marginBottom: 6, color: '#111' },
  mSub: { color: '#555', marginBottom: 16 },
  mInput: {
    borderWidth: 1, borderColor: '#ddd', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: '#000', marginBottom: 10,
  },
  mBtn: { backgroundColor: '#1a73e8', paddingVertical: 14, borderRadius: 12, alignItems: 'center' },
  mBtnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  mMsg: { color: '#555', marginVertical: 10, fontSize: 13 },
  mHead: { fontSize: 16, fontWeight: '600', marginTop: 24, marginBottom: 4, color: '#111' },
  sureOverlay: {
    position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center', padding: 20,
  },
  sureCard: { backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  sureTitle: { fontSize: 20, fontWeight: 'bold', marginBottom: 8, color: '#111' },
  sureText: { fontSize: 14, color: '#444', marginBottom: 16 },
  sureBtns: { flexDirection: 'row', gap: 12 },
  sureBtn: { flex: 1, paddingVertical: 14, borderRadius: 12, alignItems: 'center' },
  nickText: { fontSize: 15, fontWeight: '600', color: '#222' },
  targetText: { fontSize: 12, color: '#777', marginTop: 2 },
});