import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, Alert, StyleSheet, Vibration, Modal, FlatList, AppState, Linking,
} from 'react-native';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAudioPlayer, setAudioModeAsync } from 'expo-audio';
import MapPicker, { Coord, MapPickerHandle } from '../components/MapPicker';
import SearchBar from '../components/SearchBar';
import RadiusDropdown, { fmtRadius } from '../components/RadiusDropdown';
import {
  ACTIVE_KEY, RINGING_KEY, startBackground, stopBackground,
  fireAlarmNotifications, cancelAlarmNotifications,
} from '../tasks/alarmTask';

type ActiveAlarm = { dest: Coord; radius: number; name: string; needExit: boolean };
type HistoryItem = { id: string; name: string; lat: number; lng: number; radius: number; time: string };
type Confirm = {
  type: 'start' | 'cancel';
  time: string;
  loading: boolean;
};

const HISTORY_KEY = 'alarm_history';

function distanceM(a: Coord, b: Coord) {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function fmt(m: number) {
  const km = Math.floor(m / 1000);
  const meters = Math.round(m % 1000);
  return km > 0 ? `${km} km ${meters} m` : `${meters} m`;
}

// Shortest distance (meters) from a point to the route line
function distToRouteM(p: Coord, pts: Coord[]) {
  const mLat = 111320;
  const mLng = 111320 * Math.cos((p.latitude * Math.PI) / 180);
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = (pts[i].longitude - p.longitude) * mLng;
    const ay = (pts[i].latitude - p.latitude) * mLat;
    const bx = (pts[i + 1].longitude - p.longitude) * mLng;
    const by = (pts[i + 1].latitude - p.latitude) * mLat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : -(ax * dx + ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) best = d;
  }
  return best;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
  ]);
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.cRow}>
      <Text style={s.cLabel}>{label}</Text>
      <Text style={s.cValue}>{value}</Text>
    </View>
  );
}

export default function Home() {
  const insets = useSafeAreaInsets();
  const mapRef = useRef<MapPickerHandle>(null);
  const [permission, setPermission] = useState<'loading' | 'granted' | 'denied'>('loading');
  const [canAsk, setCanAsk] = useState(true);
  const [user, setUser] = useState<Coord | null>(null);
  const [heading, setHeading] = useState(0);
  const [destination, setDestination] = useState<Coord | null>(null);
  const [placeName, setPlaceName] = useState('');
  const [radius, setRadius] = useState(100);
  const [route, setRoute] = useState<Coord[] | null>(null);
  const [roadDist, setRoadDist] = useState<number | null>(null);

  const [alarm, setAlarm] = useState<ActiveAlarm | null>(null);
  const [restored, setRestored] = useState(false);
  const [ringing, setRinging] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [cardH, setCardH] = useState(0);
  // "Are you sure?" for deleting history (button waits 1 second)
  const [histSure, setHistSure] = useState<
    { kind: 'one' | 'all'; id?: string; label: string; loading: boolean } | null
  >(null);
  const histTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lastRoute = useRef<{ key: string; from: Coord } | null>(null);
  const reqId = useRef(0);
  const routeRef = useRef<Coord[] | null>(null);
  routeRef.current = route;
  const lastFetchAt = useRef(0);
  const smooth = useRef<number | null>(null);
  const lastSent = useRef(0);
  const lastTime = useRef(0);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ringingRef = useRef(false);
  // Loaded once, so it is ready the moment the alarm rings
  const player = useAudioPlayer(require('../../assets/sounds/alarm.wav'));
  const active = alarm !== null;

  // Loud looping alarm sound
  const startSound = async () => {
    try {
      await setAudioModeAsync({
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        interruptionMode: 'doNotMix',
      });
      player.loop = true;
      player.volume = 1.0;
      try { await player.seekTo(0); } catch {}
      player.play();
    } catch (e) {
      console.warn('Alarm sound failed:', e);
    }
  };

  const stopSound = () => {
    try { player.pause(); } catch {}
  };

  const startRing = () => {
    if (ringingRef.current) return;
    ringingRef.current = true;
    setRinging(true);
    Vibration.vibrate([0, 800, 400, 800], true);
    startSound();
  };

  // Pull changes made by the background task (needExit cleared / arrived)
  const syncFromStorage = async () => {
    try {
      const a = await AsyncStorage.getItem(ACTIVE_KEY);
      if (a) {
        const p = JSON.parse(a);
        setAlarm((cur) => (cur && cur.needExit && !p.needExit ? { ...cur, needExit: false } : cur));
      }
      if (await AsyncStorage.getItem(RINGING_KEY)) {
        startRing();
        // App is on screen: the in-app sound takes over, so remove the
        // looping notification to avoid two sounds at once.
        if (AppState.currentState === 'active') cancelAlarmNotifications();
      }
    } catch {}
  };

  // Shows the system popup. If the user has blocked it, canAsk becomes false
  // and the button changes to "Open settings".
  const askPermission = async () => {
    const res = await Location.requestForegroundPermissionsAsync();
    setPermission(res.status === 'granted' ? 'granted' : 'denied');
    setCanAsk(res.canAskAgain);
  };

  useEffect(() => { askPermission(); }, []);

  useEffect(() => {
    AsyncStorage.getItem(HISTORY_KEY)
      .then((v) => { if (v) setHistory(JSON.parse(v)); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => { if (confirmTimer.current) clearTimeout(confirmTimer.current); };
  }, []);

  // Restore an armed alarm if the app was closed / killed
  useEffect(() => {
    (async () => {
      try {
        const a = await AsyncStorage.getItem(ACTIVE_KEY);
        if (a) setAlarm(JSON.parse(a));
        if (await AsyncStorage.getItem(RINGING_KEY)) {
          startRing();
          if (AppState.currentState === 'active') cancelAlarmNotifications();
        }
      } catch {}
      setRestored(true);
    })();
  }, []);

  // Persist the armed alarm so the background task can read it
  useEffect(() => {
    if (!restored) return;
    if (alarm) AsyncStorage.setItem(ACTIVE_KEY, JSON.stringify(alarm)).catch(() => {});
    else AsyncStorage.removeItem(ACTIVE_KEY).catch(() => {});
  }, [alarm, restored]);

  // When the user comes back to the app (also from phone settings),
  // check what happened in the background and re-check location permission
  useEffect(() => {
    const sub = AppState.addEventListener('change', async (st) => {
      if (st === 'active') {
        syncFromStorage();
        try {
          const p = await Location.getForegroundPermissionsAsync();
          setPermission(p.status === 'granted' ? 'granted' : 'denied');
          setCanAsk(p.canAskAgain);
        } catch {}
      }
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!active) return;
    const t = setInterval(syncFromStorage, 3000);
    return () => clearInterval(t);
  }, [active]);

  // Location + steady heading
  useEffect(() => {
    if (permission !== 'granted') return;
    let posSub: Location.LocationSubscription | undefined;
    let headSub: Location.LocationSubscription | undefined;
    let cancelled = false;

    (async () => {
      const last = await Location.getLastKnownPositionAsync();
      if (last && !cancelled) {
        setUser((prev) => prev ?? { latitude: last.coords.latitude, longitude: last.coords.longitude });
      }

      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Low })
        .then((p) => {
          if (!cancelled)
            setUser((prev) => prev ?? { latitude: p.coords.latitude, longitude: p.coords.longitude });
        })
        .catch(() => {});

      const ps = await Location.watchPositionAsync(
        {
          accuracy: active ? Location.Accuracy.High : Location.Accuracy.Balanced,
          distanceInterval: active ? 1 : 3,
          timeInterval: 1000,
        },
        (loc) => setUser({ latitude: loc.coords.latitude, longitude: loc.coords.longitude })
      );

      const hs = await Location.watchHeadingAsync((h) => {
        const raw = h.trueHeading >= 0 ? h.trueHeading : h.magHeading;
        if (smooth.current === null) {
          smooth.current = raw;
        } else {
          const diff = ((raw - smooth.current + 540) % 360) - 180;
          smooth.current = (smooth.current + diff * 0.2 + 360) % 360;
        }
        const v = Math.round(smooth.current);
        const change = Math.abs(((v - lastSent.current + 540) % 360) - 180);
        const now = Date.now();
        if (change >= 4 && now - lastTime.current > 150) {
          lastSent.current = v;
          lastTime.current = now;
          setHeading(v);
        }
      });

      if (cancelled) { ps.remove(); hs.remove(); return; }
      posSub = ps;
      headSub = hs;
    })();

    return () => { cancelled = true; posSub?.remove(); headSub?.remove(); };
  }, [permission, active]);

  // Keep screen on while the alarm is armed
  useEffect(() => {
    if (alarm) activateKeepAwakeAsync('alarm');
    else deactivateKeepAwake('alarm');
    return () => { deactivateKeepAwake('alarm'); };
  }, [alarm]);

  // THE ALARM (foreground check; the background task does the same when the app is closed)
  useEffect(() => {
    if (!alarm || ringing || !user) return;
    const d = distanceM(user, alarm.dest);
    if (alarm.needExit) {
      if (d > alarm.radius + 10) setAlarm({ ...alarm, needExit: false });
      return;
    }
    if (d <= alarm.radius) {
      AsyncStorage.setItem(RINGING_KEY, '1').catch(() => {});
      stopBackground();
      startRing();
      // App on screen -> in-app ringing screen is enough.
      // Screen off / app in background -> the full-screen notification wakes the phone.
      if (AppState.currentState !== 'active') fireAlarmNotifications(alarm.name);
    }
  }, [user, alarm, ringing]);

  useEffect(() => {
    setRoute(null);
    setRoadDist(null);
    lastRoute.current = null;
  }, [destination]);

  // Road route (free OSRM), straight line as fallback
  useEffect(() => {
    if (!destination || !user) return;
    const key = `${destination.latitude},${destination.longitude}`;
    const last = lastRoute.current;
    const now = Date.now();
    if (last && last.key === key) {
      // Same destination: only re-route if I left the line (wrong turn)
      // or have moved far along it. Max once every 5 seconds.
      const r = routeRef.current;
      const offRoute = r && r.length > 1 ? distToRouteM(user, r) > 40 : true;
      const movedFar = distanceM(last.from, user) > 200;
      if (!offRoute && !movedFar) return;
      if (now - lastFetchAt.current < 5000) return;
    }
    lastRoute.current = { key, from: user };
    lastFetchAt.current = now;
    const id = ++reqId.current;

    (async () => {
      try {
        const url =
          `https://router.project-osrm.org/route/v1/driving/` +
          `${user.longitude},${user.latitude};${destination.longitude},${destination.latitude}` +
          `?overview=full&geometries=geojson`;
        const res = await withTimeout(fetch(url), 8000);
        const data = await res.json();
        const r = data?.routes?.[0];
        if (!r) throw new Error('no route');
        if (id !== reqId.current) return;
        setRoute(r.geometry.coordinates.map(([lng, lat]: number[]) => ({ latitude: lat, longitude: lng })));
        setRoadDist(r.distance);
      } catch {
        if (id !== reqId.current) return;
        setRoute([user, destination]);
        setRoadDist(null);
      }
    })();
  }, [destination, user]);

  const saveHistory = async (a: ActiveAlarm) => {
    const exists = history.some(
      (h) => h.name === a.name || distanceM({ latitude: h.lat, longitude: h.lng }, a.dest) < 50
    );
    if (exists) return;
    const item: HistoryItem = {
      id: String(Date.now()),
      name: a.name,
      lat: a.dest.latitude,
      lng: a.dest.longitude,
      radius: a.radius,
      time: new Date().toLocaleString(),
    };
    const next = [item, ...history];
    setHistory(next);
    try { await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch {}
  };

  const openConfirm = (type: 'start' | 'cancel') => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    setConfirm({ type, time: new Date().toLocaleString(), loading: true });
    confirmTimer.current = setTimeout(() => {
      setConfirm((c) => (c ? { ...c, loading: false } : c));
    }, 1000);
  };

  const closeConfirm = () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    setConfirm(null);
  };

  const onSubmit = () => {
    if (!destination) return Alert.alert('Pick a place first');
    if (!user) return Alert.alert('Please wait', 'Still getting your current location.');
    openConfirm('start');
  };

  const confirmOk = async () => {
    if (!confirm) return;
    const c = confirm;
    closeConfirm();

    if (c.type === 'start' && destination) {
      const a: ActiveAlarm = {
        dest: destination,
        radius,
        name: placeName || 'Selected point',
        needExit: false,
      };
      try {
        await AsyncStorage.removeItem(RINGING_KEY);
        await AsyncStorage.setItem(ACTIVE_KEY, JSON.stringify(a));
      } catch {}
      setAlarm(a);

      const res = await startBackground();
      if (!res.ok) {
        // Tracking did not start, so do not show "Alarm is ON"
        setAlarm(null);
        Alert.alert(
          'Could not start tracking',
          'Tracking could not start.' + (res.error ? `\n\nDetails: ${res.error}` : ''),
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Open settings', onPress: () => Linking.openSettings() },
          ]
        );
      }
    } else {
      await stopBackground();
      try { await AsyncStorage.removeItem(RINGING_KEY); } catch {}
      setAlarm(null);
      // Cancelled: remove the destination, circle and route from the map
      setDestination(null);
      setPlaceName('');
    }
  };

  const stopRinging = async () => {
    const finished = alarm;
    Vibration.cancel();
    stopSound();
    ringingRef.current = false;
    // Clear the alarm FIRST. If it stays set, the check effect sees "still inside
    // the area" and rings again, which is why STOP needed two taps.
    setAlarm(null);
    // Arrived and stopped: remove the destination, circle and route from the map
    setDestination(null);
    setPlaceName('');
    setRinging(false);
    try { await AsyncStorage.removeItem(RINGING_KEY); } catch {}
    await stopBackground();
    await cancelAlarmNotifications();
    if (finished) await saveHistory(finished);
  };

  const openHistSure = (x: { kind: 'one' | 'all'; id?: string; label: string }) => {
    if (histTimer.current) clearTimeout(histTimer.current);
    setHistSure({ ...x, loading: true });
    histTimer.current = setTimeout(() => {
      setHistSure((c) => (c ? { ...c, loading: false } : c));
    }, 1000);
  };
  const closeHistSure = () => {
    if (histTimer.current) clearTimeout(histTimer.current);
    setHistSure(null);
  };
  const histSureOk = async () => {
    if (!histSure) return;
    const c = histSure;
    closeHistSure();
    if (c.kind === 'one' && c.id) await removeHistoryItem(c.id);
    if (c.kind === 'all') await clearHistory();
  };

  const removeHistoryItem = async (id: string) => {
    const next = history.filter((h) => h.id !== id);
    setHistory(next);
    try { await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch {}
  };

  const clearHistory = async () => {
    setHistory([]);
    try { await AsyncStorage.removeItem(HISTORY_KEY); } catch {}
  };

  if (permission !== 'granted') {
    return (
      <View style={s.center}>
        <Text style={s.title}>Location is required</Text>
        <Text style={s.sub}>
          {canAsk
            ? 'The alarm needs your location to know when you arrive.'
            : 'Location is turned off. Open settings, tap Permissions > Location, and choose "Allow only while using the app".'}
        </Text>
        <TouchableOpacity
          style={s.submit}
          onPress={canAsk ? askPermission : () => Linking.openSettings()}
        >
          <Text style={s.submitText}>{canAsk ? 'Allow location' : 'Open settings'}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const target = alarm ? alarm.dest : destination;
  const straight = user && target ? distanceM(user, target) : null;
  const cTargetName = alarm ? alarm.name : placeName || 'Selected point';
  const cRadius = alarm ? alarm.radius : radius;
  const btnBottom = insets.bottom + 16 + cardH + 12;

  return (
    <View style={{ flex: 1 }}>
      <MapPicker
        ref={mapRef}
        user={user}
        destination={alarm ? alarm.dest : destination}
        radius={alarm ? alarm.radius : radius}
        heading={heading}
        route={route}
        onPick={(c) => {
          if (active) return;
          setDestination(c);
          setPlaceName('Selected on map');
        }}
      />

      {!active && (
        <View style={[s.top, { top: insets.top + 10 }]}>
          <SearchBar near={user} onSelect={(c, name) => { setDestination(c); setPlaceName(name); }} />
          <TouchableOpacity style={s.histBtn} onPress={() => setShowHistory(true)}>
            <Text style={s.histText}>History ({history.length})</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Blue = my location, Red = destination (only when one is set) */}
      <View style={[s.fabWrap, { bottom: btnBottom }]} pointerEvents="box-none">
        {target && (
          <TouchableOpacity
            style={[s.fab, { backgroundColor: '#ea4335' }]}
            onPress={() => mapRef.current?.goDest()}
          />
        )}
        <TouchableOpacity
          style={[s.fab, { backgroundColor: '#1a73e8' }]}
          onPress={() => mapRef.current?.goUser()}
        />
      </View>

      <View
        style={[s.bottom, { bottom: insets.bottom + 16 }]}
        onLayout={(e) => setCardH(e.nativeEvent.layout.height)}
      >
        {active ? (
          <>
            <Text style={s.armed}>Alarm is ON</Text>
            <Text numberOfLines={1} style={s.place}>{alarm!.name}</Text>
            {alarm!.needExit && (
              <Text style={s.waiting}>You are inside the area. It will ring when you leave and come back.</Text>
            )}
            {straight !== null && (
              <Text style={s.dist}>{fmt(straight)} away  ·  rings at {fmtRadius(alarm!.radius)}</Text>
            )}
            <TouchableOpacity
              style={[s.submit, { backgroundColor: '#d93025' }]}
              onPress={() => openConfirm('cancel')}
            >
              <Text style={s.submitText}>Cancel alarm</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <Text numberOfLines={1} style={s.place}>
              {!user ? 'Getting your location...' : placeName || 'Search a place or tap on the map'}
            </Text>
            {straight !== null && (
              <Text style={s.dist}>
                {fmt(straight)} away{roadDist !== null ? `  ·  by road ${fmt(roadDist)}` : ''}
              </Text>
            )}
            <View style={s.row}>
              <View style={{ width: 120 }}>
                <RadiusDropdown value={radius} onChange={setRadius} />
              </View>
              <TouchableOpacity style={[s.submit, { flex: 1, marginLeft: 12 }]} onPress={onSubmit}>
                <Text style={s.submitText}>Submit</Text>
              </TouchableOpacity>
            </View>
          </>
        )}
      </View>

      {/* Check screen before start / cancel */}
      <Modal visible={confirm !== null} transparent animationType="fade" onRequestClose={closeConfirm}>
        <View style={s.overlay}>
          <View style={s.card}>
            <Text style={s.cTitle}>
              {confirm?.type === 'start' ? 'Start tracking?' : 'Stop tracking?'}
            </Text>
            <Row label="Date & time" value={confirm?.time ?? ''} />
            <Row
              label="Your location"
              value={
                user
                  ? `${user.latitude.toFixed(5)}, ${user.longitude.toFixed(5)}`
                  : 'Getting your location...'
              }
            />
            <Row label="Destination" value={cTargetName} />
            <Row label="Alarm distance" value={fmtRadius(cRadius)} />
            {straight !== null && <Row label="Distance now" value={`${fmt(straight)} away`} />}
            <View style={s.cButtons}>
              <TouchableOpacity style={[s.cBtn, { backgroundColor: '#f1f3f4' }]} onPress={closeConfirm}>
                <Text style={[s.submitText, { color: '#333' }]}>
                  {confirm?.type === 'start' ? 'Back' : 'Keep alarm on'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  s.cBtn,
                  { backgroundColor: confirm?.type === 'cancel' ? '#d93025' : '#1a73e8' },
                  confirm?.loading && { opacity: 0.5 },
                ]}
                disabled={confirm?.loading}
                onPress={confirmOk}
              >
                <Text style={s.submitText}>
                  {confirm?.loading ? 'Please wait...' : confirm?.type === 'start' ? 'OK, start' : 'Yes, stop'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Ringing screen */}
      <Modal visible={ringing} animationType="fade" onRequestClose={() => {}}>
        <View style={s.ringWrap}>
          <Text style={s.ringTitle}>You have arrived!</Text>
          <Text style={s.ringSub}>{alarm?.name}</Text>
          <TouchableOpacity style={s.stopBtn} onPress={stopRinging}>
            <Text style={s.stopText}>STOP</Text>
          </TouchableOpacity>
        </View>
      </Modal>

      {/* History */}
      <Modal visible={showHistory} animationType="slide" onRequestClose={() => { closeHistSure(); setShowHistory(false); }}>
        <View style={[s.histWrap, { paddingTop: insets.top + 12 }]}>
          <Text style={s.title}>Alarm history</Text>
          <FlatList
            data={history}
            keyExtractor={(h) => h.id}
            ListEmptyComponent={<Text style={s.sub}>No alarms yet.</Text>}
            renderItem={({ item }) => (
              <View style={s.histRow}>
                <TouchableOpacity
                  style={s.histItem}
                  onPress={() => {
                    setDestination({ latitude: item.lat, longitude: item.lng });
                    setPlaceName(item.name);
                    setRadius(item.radius);
                    setShowHistory(false);
                  }}
                >
                  <Text numberOfLines={2} style={s.histName}>{item.name}</Text>
                  <Text style={s.histMeta}>{fmtRadius(item.radius)}  ·  {item.time}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={s.histX}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  onPress={() => openHistSure({ kind: 'one', id: item.id, label: item.name })}
                >
                  <Text style={s.histXText}>✕</Text>
                </TouchableOpacity>
              </View>
            )}
          />
          <View style={{ flexDirection: 'row', gap: 12, paddingBottom: insets.bottom + 12 }}>
            {history.length > 0 && (
              <TouchableOpacity style={[s.submit, { flex: 1, backgroundColor: '#d93025' }]} onPress={() => openHistSure({ kind: 'all', label: `All ${history.length} saved alarms` })}>
                <Text style={s.submitText}>Clear</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={[s.submit, { flex: 1 }]} onPress={() => setShowHistory(false)}>
              <Text style={s.submitText}>Close</Text>
            </TouchableOpacity>
          </View>

          {histSure && (
            <View style={s.histOverlay}>
              <View style={s.card}>
                <Text style={s.cTitle}>{histSure.kind === 'all' ? 'Clear all history?' : 'Delete this alarm?'}</Text>
                <Text style={s.cMsg}>{histSure.label}</Text>
                <View style={s.cButtons}>
                  <TouchableOpacity style={[s.cBtn, { backgroundColor: '#f1f3f4' }]} onPress={closeHistSure}>
                    <Text style={[s.submitText, { color: '#333' }]}>No</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[s.cBtn, { backgroundColor: '#d93025' }, histSure.loading && { opacity: 0.5 }]}
                    disabled={histSure.loading}
                    onPress={histSureOk}
                  >
                    <Text style={s.submitText}>{histSure.loading ? 'Please wait...' : 'Yes, delete'}</Text>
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
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
  title: { fontSize: 22, fontWeight: 'bold', marginBottom: 8 },
  sub: { textAlign: 'center', marginBottom: 20, color: '#555' },
  top: { position: 'absolute', left: 16, right: 16 },
  histBtn: {
    alignSelf: 'flex-end', marginTop: 8, backgroundColor: '#fff',
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, elevation: 6,
  },
  histText: { color: '#1a73e8', fontWeight: '600' },
  bottom: {
    position: 'absolute', left: 16, right: 16, backgroundColor: '#fff',
    borderRadius: 18, padding: 14, elevation: 8,
  },
  fabWrap: { position: 'absolute', right: 16, alignItems: 'center', gap: 12 },
  fab: {
    width: 46, height: 46, borderRadius: 23,
    borderWidth: 4, borderColor: '#fff', elevation: 8,
  },
  armed: { color: '#188038', fontWeight: 'bold', fontSize: 16, marginBottom: 2 },
  waiting: { color: '#b06000', fontSize: 13, marginBottom: 4 },
  place: { marginBottom: 4, color: '#333', fontSize: 14 },
  dist: { marginBottom: 10, color: '#1a73e8', fontSize: 15, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center' },
  submit: { backgroundColor: '#1a73e8', paddingVertical: 14, paddingHorizontal: 24, borderRadius: 12, alignItems: 'center' },
  submitText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', padding: 20 },
  card: { backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  cTitle: { fontSize: 20, fontWeight: 'bold', marginBottom: 12, color: '#111' },
  histOverlay: {
    position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center', padding: 20,
  },
  cMsg: { fontSize: 14, color: '#444', marginBottom: 16 },
  cRow: { marginBottom: 10 },
  cLabel: { fontSize: 12, color: '#777', marginBottom: 2 },
  cValue: { fontSize: 15, color: '#222' },
  cButtons: { flexDirection: 'row', gap: 12, marginTop: 8 },
  cBtn: { flex: 1, paddingVertical: 14, borderRadius: 12, alignItems: 'center' },
  ringWrap: { flex: 1, backgroundColor: '#d93025', justifyContent: 'center', alignItems: 'center', padding: 24 },
  ringTitle: { color: '#fff', fontSize: 34, fontWeight: 'bold', marginBottom: 8 },
  ringSub: { color: '#fff', fontSize: 16, textAlign: 'center', marginBottom: 40 },
  stopBtn: { backgroundColor: '#fff', paddingVertical: 20, paddingHorizontal: 80, borderRadius: 50 },
  stopText: { color: '#d93025', fontSize: 26, fontWeight: 'bold' },
  histWrap: { flex: 1, padding: 16, backgroundColor: '#fff' },
  histRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#eee' },
  histItem: { flex: 1, paddingVertical: 12 },
  histX: { paddingHorizontal: 14, paddingVertical: 10 },
  histXText: { fontSize: 18, color: '#777' },
  histName: { fontSize: 15, color: '#222' },
  histMeta: { fontSize: 12, color: '#777', marginTop: 2 },
});