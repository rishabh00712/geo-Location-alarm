import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';
import { WebView } from 'react-native-webview';

export type Coord = { latitude: number; longitude: number };
export type MapPickerHandle = { goUser: () => void; goDest: () => void };

type Props = {
  user: Coord | null;
  destination: Coord | null;
  radius: number;
  heading: number;
  route?: Coord[] | null;
  onPick: (c: Coord) => void;
};

const WebViewAny: any = WebView;

const HTML = `
<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0;padding:0;}</style>
</head><body><div id="map"></div>
<script>
var map = L.map('map',{zoomControl:false}).setView([20,78],5);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
  maxZoom:19,
  attribution:'© OpenStreetMap contributors'
}).addTo(map);

var userM=null, destM=null, circle=null;
var first=true, lastDestKey=null;

var userIcon = L.divIcon({
  className:'', iconSize:[44,44], iconAnchor:[22,22],
  html:'<div id="uwrap" style="width:44px;height:44px;position:relative;">'
    + '<div style="position:absolute;left:7px;top:-8px;width:30px;height:30px;'
    + 'background:radial-gradient(circle at 50% 100%, rgba(26,115,232,0.6), rgba(26,115,232,0) 75%);'
    + 'clip-path:polygon(50% 100%,0 0,100% 0);"></div>'
    + '<div style="position:absolute;left:14px;top:14px;width:16px;height:16px;border-radius:50%;'
    + 'background:#1a73e8;border:3px solid #fff;box-sizing:border-box;box-shadow:0 0 4px rgba(0,0,0,.4);"></div>'
    + '</div>'
});

var lastH=null, curRot=0;
function applyHeading(){
  var w=document.getElementById('uwrap');
  if(!w||lastH===null){ return; }
  w.style.transition='transform 0.35s linear';
  w.style.transform='rotate('+curRot+'deg)';
}
function setUser(lat,lng){
  if(!userM){ userM=L.marker([lat,lng],{icon:userIcon,zIndexOffset:1000}).addTo(map); applyHeading(); }
  else { userM.setLatLng([lat,lng]); }
  if(first){ map.setView([lat,lng],16); first=false; }
}
function setHeading(h){
  if(lastH===null){ curRot=h; }
  else { curRot+=((h-lastH+540)%360)-180; }
  lastH=h;
  applyHeading();
}

/* Destination: marker + circle are created ONCE per destination.
   Changing the radius only resizes the circle (see setRadius). */
function setDest(lat,lng,r){
  var key=lat+','+lng;
  if(key===lastDestKey && destM && circle){ return; }
  if(destM){ map.removeLayer(destM); }
  if(circle){ map.removeLayer(circle); }
  destM=L.circleMarker([lat,lng],{radius:8,color:'#ffffff',weight:3,fillColor:'#ea4335',fillOpacity:1}).addTo(map);
  circle=L.circle([lat,lng],{radius:r,color:'#ea4335',weight:2,fillColor:'#ea4335',fillOpacity:0.15}).addTo(map);
  lastDestKey=key;
  map.fitBounds(circle.getBounds(),{padding:[80,80]});
}
function setRadius(r){
  if(circle){ circle.setRadius(r); }   // destination and camera stay exactly where they are
}
function clearDest(){
  if(destM){ map.removeLayer(destM); destM=null; }
  if(circle){ map.removeLayer(circle); circle=null; }
  lastDestKey=null;
}
function goUser(){
  if(userM){ map.setView(userM.getLatLng(), Math.max(map.getZoom(),16), {animate:true}); }
}
function goDest(){
  if(circle){ map.fitBounds(circle.getBounds(),{padding:[80,80]}); }
}

/* Route line: simple dashed blue line (- - - -).
   Replaced every time a new route arrives, removed when there is none. */
var routeLine=null;
function setRoute(pts){
  if(routeLine){ map.removeLayer(routeLine); routeLine=null; }
  if(!pts || pts.length<2){ return; }
  routeLine=L.polyline(pts,{color:'#1a73e8',weight:4,opacity:0.9,dashArray:'10,10',lineCap:'butt',lineJoin:'round',interactive:false}).addTo(map);
}

map.on('click',function(e){
  window.ReactNativeWebView.postMessage(JSON.stringify({lat:e.latlng.lat,lng:e.latlng.lng}));
});

/* ---------- Bus stops (OpenStreetMap / Overpass) ---------- */
var MIN_STOP_ZOOM = 8;
var stopLayer=L.layerGroup().addTo(map);
var stopIds={}, stopTimer=null, stopCount=0;
var stopIcon=L.divIcon({
  className:'', iconSize:[26,26], iconAnchor:[13,13],
  html:'<div style="width:26px;height:26px;border-radius:7px;background:#1a73e8;border:2px solid #fff;box-sizing:border-box;box-shadow:0 0 3px rgba(0,0,0,.4);text-align:center;line-height:22px;font-size:14px;">🚌</div>'
});

function loadStops(){
  if(map.getZoom()<MIN_STOP_ZOOM){ return; }
  if(stopCount>3000){ stopLayer.clearLayers(); stopIds={}; stopCount=0; }
  var b=map.getBounds();
  var q='[out:json][timeout:25];node["highway"="bus_stop"]('
    +b.getSouth()+','+b.getWest()+','+b.getNorth()+','+b.getEast()+');out 800;';
  fetch('https://overpass-api.de/api/interpreter',{method:'POST',body:'data='+encodeURIComponent(q)})
    .then(function(r){ return r.json(); })
    .then(function(d){
      (d.elements||[]).forEach(function(n){
        if(stopIds[n.id]){ return; }
        stopIds[n.id]=true;
        stopCount++;
        var name=(n.tags&&(n.tags.name||n.tags['name:en']))||'Bus stop (no name)';
        var el=document.createElement('div');
        el.textContent=name;
        L.marker([n.lat,n.lon],{icon:stopIcon}).bindPopup(el).addTo(stopLayer);
      });
    })
    .catch(function(){});
}
map.on('moveend',function(){ clearTimeout(stopTimer); stopTimer=setTimeout(loadStops,600); });
</script></body></html>
`;

const MapPicker = forwardRef<MapPickerHandle, Props>(function MapPicker(
  { user, destination, radius, heading, route, onPick },
  outerRef
) {
  const ref = useRef<any>(null);
  const [ready, setReady] = useState(false);
  const radiusRef = useRef(radius);
  radiusRef.current = radius;

  useImperativeHandle(outerRef, () => ({
    goUser: () => ref.current?.injectJavaScript('goUser();true;'),
    goDest: () => ref.current?.injectJavaScript('goDest();true;'),
  }));

  useEffect(() => {
    if (ready && user) {
      ref.current?.injectJavaScript(`setUser(${user.latitude},${user.longitude});true;`);
    }
  }, [ready, user]);

  useEffect(() => {
    if (ready) ref.current?.injectJavaScript(`setHeading(${heading});true;`);
  }, [ready, heading]);

  // destination changed -> place marker + circle
  useEffect(() => {
    if (ready && destination) {
      ref.current?.injectJavaScript(
        `setDest(${destination.latitude},${destination.longitude},${radiusRef.current});true;`
      );
    }
  }, [ready, destination]);

  // destination removed (alarm cancelled) -> remove marker + circle
  useEffect(() => {
    if (ready && !destination) ref.current?.injectJavaScript('clearDest();true;');
  }, [ready, destination]);

  // radius changed -> ONLY resize the circle
  useEffect(() => {
    if (ready) ref.current?.injectJavaScript(`setRadius(${radius});true;`);
  }, [ready, radius]);

  // route changed -> redraw the line (or remove it when there is none)
  useEffect(() => {
    if (!ready) return;
    if (!route || route.length < 2) {
      ref.current?.injectJavaScript('setRoute(null);true;');
      return;
    }
    // long routes have thousands of points: keep about 1200 so it stays fast
    const step = Math.ceil(route.length / 1200);
    const pts = route
      .filter((_, i) => i % step === 0 || i === route.length - 1)
      .map((p) => [Number(p.latitude.toFixed(5)), Number(p.longitude.toFixed(5))]);
    ref.current?.injectJavaScript(`setRoute(${JSON.stringify(pts)});true;`);
  }, [ready, route]);

  return (
    <WebViewAny
      ref={ref}
      originWhitelist={['*']}
      source={{ html: HTML, baseUrl: 'https://localhost' }}
      style={StyleSheet.absoluteFill}
      onLoadEnd={() => setReady(true)}
      onMessage={(e: any) => {
        const d = JSON.parse(e.nativeEvent.data);
        onPick({ latitude: d.lat, longitude: d.lng });
      }}
      javaScriptEnabled
    />
  );
});

export default MapPicker;