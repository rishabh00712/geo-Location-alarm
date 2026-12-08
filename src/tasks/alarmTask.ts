import * as TaskManager from 'expo-task-manager';
import * as Location from 'expo-location';
import notifee, {
  AndroidImportance,
  AndroidCategory,
  AndroidVisibility,
} from '@notifee/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

export const ALARM_TASK = 'geoalarm-background-task';
export const ACTIVE_KEY = 'active_alarm';
export const RINGING_KEY = 'alarm_ringing';

// New channel id on purpose: Android never lets an app change the sound of an
// existing channel, so old channels would keep their silent settings.
export const ALARM_CHANNEL = 'alarm_full_screen';
const ALARM_NOTIF_ID = 'arrival_alarm';

// Notifee needs a background event handler registered, even an empty one.
notifee.onBackgroundEvent(async () => {});

function dist(aLat: number, aLng: number, bLat: number, bLng: number) {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function ensureAlarmChannel() {
  try {
    await notifee.createChannel({
      id: ALARM_CHANNEL,
      name: 'Arrival alarm',
      importance: AndroidImportance.HIGH, // HIGH is needed for full-screen
      // File name WITHOUT extension. The expo-notifications plugin in app.json
      // copies assets/sounds/alarm.wav to res/raw/alarm.wav.
      sound: 'alarm',
      vibration: true,
      vibrationPattern: [300, 800, 400, 800],
      bypassDnd: true,
      visibility: AndroidVisibility.PUBLIC,
    });
  } catch {
    // Never let channel setup block tracking from starting
  }
}

// Shows ONE notification that:
//  - opens the app full screen over the lock screen / when the screen is off
//  - keeps sounding (loops) until the user presses STOP or opens the app
// Using a fixed id means calling this twice just updates the same notification.
export async function fireAlarmNotifications(name: string) {
  try {
    await ensureAlarmChannel();
    await notifee.displayNotification({
      id: ALARM_NOTIF_ID,
      title: 'You have arrived!',
      body: name,
      android: {
        channelId: ALARM_CHANNEL,
        category: AndroidCategory.ALARM,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        sound: 'alarm',
        loopSound: true,
        ongoing: true,
        autoCancel: false,
        // The part that opens the app on a locked / sleeping phone
        fullScreenAction: { id: 'default' },
        // Tapping the notification also opens the app
        pressAction: { id: 'default', launchActivity: 'default' },
      },
    });
  } catch {}
}

// Call when the user presses STOP / cancels.
export async function cancelAlarmNotifications() {
  try { await notifee.cancelNotification(ALARM_NOTIF_ID); } catch {}
}

TaskManager.defineTask(ALARM_TASK, async ({ data, error }: any) => {
  if (error || !data) return;
  try {
    if (await AsyncStorage.getItem(RINGING_KEY)) return;
    const raw = await AsyncStorage.getItem(ACTIVE_KEY);
    if (!raw) return;
    const alarm = JSON.parse(raw);
    const locs: Location.LocationObject[] = data.locations || [];
    const loc = locs[locs.length - 1];
    if (!loc) return;

    const d = dist(
      loc.coords.latitude, loc.coords.longitude,
      alarm.dest.latitude, alarm.dest.longitude
    );

    if (alarm.needExit) {
      if (d > alarm.radius + 10) {
        alarm.needExit = false;
        await AsyncStorage.setItem(ACTIVE_KEY, JSON.stringify(alarm));
      }
      return;
    }

    if (d <= alarm.radius) {
      await AsyncStorage.setItem(RINGING_KEY, '1');
      await fireAlarmNotifications(alarm.name);
      // Arrived: stop tracking so nothing keeps running in the background.
      if (await Location.hasStartedLocationUpdatesAsync(ALARM_TASK)) {
        await Location.stopLocationUpdatesAsync(ALARM_TASK);
      }
    }
  } catch {}
});

export type StartResult = { ok: boolean; error?: string };

// Call this while the app is open on screen (when the user taps "OK, start").
// The foreground service (the "Alarm is ON" notification) then keeps tracking
// running after the app is closed, so "While using the app" permission is enough.
// Tracking stops when the alarm rings, is cancelled, or STOP is pressed.
export async function startBackground(): Promise<StartResult> {
  try {
    try { await notifee.requestPermission(); } catch {}

    await ensureAlarmChannel();

    const fg = await Location.getForegroundPermissionsAsync();
    if (fg.status !== 'granted') {
      return { ok: false, error: 'Location permission is not granted.' };
    }

    if (!(await Location.hasStartedLocationUpdatesAsync(ALARM_TASK))) {
      await Location.startLocationUpdatesAsync(ALARM_TASK, {
        accuracy: Location.Accuracy.High,
        distanceInterval: 20,
        timeInterval: 5000,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: 'Alarm is ON',
          notificationBody: 'Tracking your location to alert you at your destination',
          notificationColor: '#1a73e8',
        },
      });
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

export async function stopBackground() {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(ALARM_TASK)) {
      await Location.stopLocationUpdatesAsync(ALARM_TASK);
    }
  } catch {}
}