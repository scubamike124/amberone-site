# App Review 4.2 (minimum functionality): native additions and the bridge

A shell that only loads a website risks rejection under 4.2. The smallest additions that give a day planner real value
on the phone, in order:

1. **Local notifications for reminders (implemented on the web side).** The server already creates in-app notices and optional
   email, but nothing reaches a closed app. `@capacitor/local-notifications` schedules the customer's upcoming reminders on the
   device, so they ring offline and with the app closed. Needs no server, no push certificate, no new account and no cost.
2. *Optional, later:* app-icon badge with today's pending reminders (`@capawesome/capacitor-badge`, a community plugin: licence and
   maintenance check first), and a share sheet for the day's agenda (`@capacitor/share`). Neither is built.
Not proposed: a WidgetKit widget or push notifications (APNs key, server sender, extra cost and review surface).

## Web-to-native bridge (implemented: `public/assets/native-bridge.js`, tests in `test/native-bridge.test.mjs`)
- **Feature detection:** the file does nothing unless `window.Capacitor.isNativePlatform()` is true when it loads. In a browser,
  `window.VeltplanNative` is never defined and nothing on any page changes (tested).
- **Opt-in:** the Account tab shows "Reminders on this device" only inside the shell. The iOS permission prompt appears only when the customer
  taps **Turn on device reminders** (never at launch). A denied permission is reported and nothing is scheduled.
- **What is mirrored:** the signed-in customer's `status = pending` reminders (from `GET /api/reminders?status=pending&limit=200`) due
  between 5 seconds and 30 days from now, soonest first, at most 60 (iOS keeps 64 pending notifications per app). Each notification
  has a stable id (FNV-1a of the reminder id), title (≤120 chars), body (≤200) and `extra.href = /app?view=reminders`. Every sync
  cancels the previous schedule first, so nothing duplicates.
- **When it runs:** on app open, after the calendar or reminders load (which follows every save, complete or delete), after enabling.
  Overlapping calls coalesce. A signed-out or failing server (non-200) leaves the existing schedule untouched.
- **Cleanup:** sign-out, account deletion and "Turn off" cancel every pending notification, so the next person on a shared phone gets nothing.
- **Tap:** opens `/app?view=reminders`; only that fixed pattern is ever followed.
- **Data on the lock screen:** the reminder title and notes appear in the notification text. Say so in the privacy answers if Apple asks.

## What it does not do (known limits)
- A repeating event's reminder is created by the server one occurrence at a time (after the previous one is delivered), so the device
  holds only the next occurrence until the app is opened again or the server creates the next reminder. The cron (every minute) creates
  it; the device schedule refreshes on next open. A full offline expansion of occurrences is a possible follow-up.
- Local notifications show as banners while the app is in the foreground only if the shell sets `presentationOptions`; the page already shows in-app notices.
- Unverified on a device (no Mac here): that `window.Capacitor.Plugins.LocalNotifications` is exposed to a page loaded from `server.url`.
  If it is not, the shell exposes the plugin through a tiny bundled script that sets `window.Capacitor.Plugins.LocalNotifications`
  (the page code does not change).

## Shell requirements (for the generator; see /tmp/claude-0/work/veltplan/SHELL-PARAMS.md)
`@capacitor/local-notifications` in the shell's dependencies, `UNUserNotificationCenter` needs no Info.plist usage string,
no background mode, no entitlement beyond the default. The shell's `server.url` must be the live HTTPS host.
