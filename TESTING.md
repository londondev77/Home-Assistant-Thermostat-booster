# Thermostat Boost — Manual Test Plan

This is a repeatable manual test checklist for the Thermostat Boost integration.
Run it after any change to `__init__.py`, `boost_actions.py`, `sensor.py`,
`switch.py`, `scheduler_utils.py`, or the Lovelace card, and before merging
the Best-practice branch into `main`.

**Always run on the test server (currently `192.168.123.53`) with test
devices only — never on a live/production instance.**

## Prerequisites

- At least 2-3 thermostats configured, one of which has a **Scheduler**
  integration schedule linked to it (for Section 3) and one that does not
  (to test the no-schedule fallback).
- A dashboard with: individual thermostat popup cards, one multi-thermostat
  card showing all test thermostats, and one Cancel-all card.
- Browser DevTools console access (for the instrumentation snippets in
  Section 6 and the direct service-call shortcuts used throughout).
- Fresh restart of Home Assistant immediately before starting, and a check
  of **Settings → System → Logs** for `thermostat_boost` errors right after
  that restart, before any other testing — this alone would have caught the
  2026-11-30 config-entry return-value regression immediately.

A quick way to call a service directly from the console (useful for short
test durations without waiting through the UI's 30-minute minimum dropdown
option), run on the dashboard page:

```js
hass.callService('thermostat_boost', 'start_boost', {
  device_id: ['<device_id>'],
  temperature_delta: 2,
  time: { hours: 0, minutes: 0, seconds: 10 }
});
```

Device IDs can be listed with:

```js
hass.callWS({ type: "config/entity_registry/list" }).then(entities =>
  console.log(entities.filter(e => e.platform === 'thermostat_boost' && e.entity_id.includes('boost_finish'))
    .map(e => ({ entity_id: e.entity_id, device_id: e.device_id })))
);
```

---

## Section 1 — Individual boost lifecycle

### 1.1 Start a boost
- **Steps:** Open a thermostat's popup card. Set a temperature offset and a
  duration. Click Start Boost.
- **Expected:** `binary_sensor.<name>_boost_active` → `on`. Target
  temperature = current room temperature + offset (rounded to the
  thermostat's setpoint step), not the old target + offset. `sensor.<name>
  _boost_finish` shows a timestamp close to now + duration.

### 1.2 Automatic lapse
- **Steps:** Start a short boost (10-30s via the console shortcut above).
  Record the thermostat's target temperature *before* starting. Wait for
  the timer to expire without touching anything.
- **Expected:** `boost_active` → `off`, `boost_finish` → `Inactive`. Target
  temperature returns to **exactly** the pre-boost value (compare the exact
  number, not just "looks about right").

### 1.3 Manual individual cancel
- **Steps:** Start a boost, then open the thermostat's popup and click
  Cancel Boost before it would naturally expire.
- **Expected:** Same as 1.2 — immediate `off`/`Inactive`, exact temperature
  restore, independent of however much time was left on the timer.

---

## Section 2 — Multi-card bulk operations

### 2.1 Multi-card start (concurrency)
- **Steps:** Select several thermostats in the multi-card, set an offset
  and duration, click Start boost on selected thermostats.
- **Expected:** All selected thermostats show `boost_active: on` with
  `boost_finish` timestamps within a few hundred milliseconds of each other
  (confirms `asyncio.gather` concurrency, not a slow sequential loop). Any
  thermostat NOT selected stays untouched.

### 2.2 Cancel-all
- **Steps:** With several boosts active, click "Cancel boost on ALL
  thermostats" (either on the multi-card or a separate Cancel-all card
  instance).
- **Expected:** Every active thermostat finishes simultaneously, each with
  an exact temperature restore (spot-check at least one, don't just check
  the on/off state).

### 2.3 Cancel-all sees thermostats outside its own card's config
- **Steps:** Start a boost on a thermostat that is **not** currently
  selected/visible in the multi-card's own saved configuration (e.g. a
  thermostat hidden on that particular card instance, or started via a
  *different* card/popup). Then click Cancel-all.
- **Expected:** It is still cancelled. Cancel-all's active-device detection
  must not be filtered through the card's own display config — only
  through real `hass.states`.

### 2.4 Mixed scenario
- **Steps:** Start several thermostats via the multi-card. Individually
  cancel one via its own popup. Then Cancel-all the rest.
- **Expected:** Each stops at the step it was told to, nothing is left
  running and nothing errors.

### 2.5 Removed-thermostat safety net
- **Steps:** With the multi-card open, remove a thermostat's config entry
  (or temporarily rename/break its underlying climate entity) without
  reloading the dashboard page.
- **Expected:** The multi-card's picker drops the removed thermostat
  without needing a page reload (`_checkDeviceListStale` safety net), and a
  Start click with that thermostat still selected does not block the other
  selected thermostats from starting (`_handleStart` filter against
  currently-valid devices).

### 2.6 New-device default visibility
- **Steps:** Add a brand-new thermostat to the integration while an
  existing multi-card is already configured and open.
- **Expected:** The new thermostat defaults to **hidden** on that existing
  card (not auto-shown and auto-selected). It should appear only once
  explicitly enabled via the card's own editor.

---

## Section 3 — Scheduler integration rules

Requires at least one thermostat with a Scheduler integration schedule
linked to it (a `switch.schedule_*` entity whose `entities` attribute
includes that thermostat), and one thermostat with **no** linked schedule.

### 3.1 Boost start disables linked schedules
- **Setup:** Thermostat with a linked, currently-**on** scheduler switch.
  Confirm the "Disable Schedules" switch on that thermostat is currently
  **off**.
- **Steps:** Start a boost.
- **Expected:** The linked `switch.schedule_*` entity turns `off`
  automatically. The thermostat's own "Disable Schedules" switch stays
  `off` (it's a boost-driven suspension, not a manual one — don't confuse
  the two).

### 3.2 Boost finish restores schedules
- **Steps:** Following on from 3.1, let the boost finish (lapse or manual
  cancel).
- **Expected:** The scheduler switch returns to `on` (its state from before
  the boost started). Target temperature is NOT separately restored from
  the snapshot in this path — the scheduler resuming is what re-applies the
  temperature.

### 3.3 Manual "Disable Schedules" toggle, independent of boost
- **Steps:** With no boost active, turn the thermostat's own "Disable
  Schedules" switch **on**.
- **Expected:** Linked scheduler switch(es) snapshot their current on/off
  state and turn off. Turn "Disable Schedules" back **off**.
- **Expected:** Scheduler switch(es) restore to their snapshotted state.

### 3.4 Manual override takes precedence during a boost
- **Setup:** Turn "Disable Schedules" **on** manually (no boost running).
- **Steps:** Start a boost on the same thermostat, then let it finish.
- **Expected:** At start: scheduler switches are *not* re-snapshotted a
  second time (they're already off from the manual toggle) — just confirm
  no error and no double-off weirdness. At finish: scheduler stays off (the
  manual override takes precedence) and a direct target-temperature
  restore is used instead of restoring the scheduler. Boost Finish going
  back to Inactive should NOT silently re-enable the schedule the user
  manually suspended.

### 3.5 Turning "Disable Schedules" off while a boost is still active
- **Steps:** Start a boost. While it's still running, turn the manual
  "Disable Schedules" switch off.
- **Expected:** The switch itself turns off (UI reflects it), but the
  scheduler is **not** restored yet — it must stay suspended until the
  boost itself finishes (checked via `_is_switch_on(... BOOST_ACTIVE)`
  inside `async_turn_off`). Confirm by checking the scheduler switch's
  state directly — it should still be off even though "Disable Schedules"
  now shows off.

### 3.6 No-schedule fallback
- **Steps:** Run 1.1-1.3 (start / auto-lapse / manual cancel) on a
  thermostat with **no** linked Scheduler switch at all.
- **Expected:** No errors from the (absent) scheduler logic; the plain
  target-temperature snapshot/restore path handles it correctly on its
  own, exactly like Section 1.

---

## Section 4 — Track On-Device Changes (external change monitoring)

Requires a thermostat with **Track On-Device Changes** switched on.

### 4.1 External change during a boost is overridden and remembered
- **Steps:** Start a boost. While it's active, change the thermostat's
  target temperature via a route that does NOT carry a user context — e.g.
  an automation calling `climate.set_temperature`, or (if testable) the
  physical device itself — to some other value.
- **Expected:** Within a few seconds, the boost target temperature is
  silently re-applied (the external change is overridden while the boost
  is running). Let the boost then lapse or be cancelled — the externally
  requested value, not the original pre-boost value, should be what the
  thermostat restores to.

### 4.2 User-driven change during a boost is NOT overridden
- **Steps:** Start a boost. While it's active, manually change the
  thermostat's target temperature through the normal Home Assistant UI
  (a real user action, carries a user context).
- **Expected:** This change is accepted and is NOT reapplied/overridden —
  only changes without a user context (automations, the device itself) are
  treated as "external" and reapplied.

### 4.3 Track On-Device Changes switched off
- **Steps:** Repeat 4.1 with the switch off.
- **Expected:** No monitoring/reapply behavior at all — an external change
  during the boost is left alone.

---

## Section 5 — Call for Heat aggregate

### 5.1 Enabling/disabling participation
- **Steps:** Toggle a thermostat's "Call for Heat enabled" switch off, then
  on again.
- **Expected:** The aggregate "Thermostat Boost Call for Heat" device's
  binary signal correctly excludes/includes that thermostat's heating-call
  state as the switch is toggled, without needing a restart.

### 5.2 Aggregate device survives entry add/remove
- **Steps:** Remove the last remaining thermostat entry (so the aggregate
  device would have nothing left to aggregate), then re-add a thermostat.
- **Expected:** No crash; the aggregate entry's lifecycle (creation/removal)
  is handled cleanly in both directions.

---

## Section 6 — UI responsiveness / flicker regression

### 6.1 No repeated re-render loop
- **Steps:** Open the dashboard with the multi-card and Cancel-all card
  visible. Paste into the console:

```js
(() => {
  const findAll = (root, sel, out=[]) => {
    root.querySelectorAll?.(sel).forEach(e => out.push(e));
    root.querySelectorAll?.('*').forEach(e => e.shadowRoot && findAll(e.shadowRoot, sel, out));
    return out;
  };
  const cards = findAll(document, 'thermostat-boost-all-card-internal, thermostat-boost-cancel-all-card-internal');
  window.__qw_test_counts = { renderStack: 0 };
  cards.forEach(c => {
    const orig = c._renderStack?.bind(c);
    if (orig) c._renderStack = async (...a) => { window.__qw_test_counts.renderStack++; return orig(...a); };
  });
  return { patched_cards: cards.length };
})()
```

  Wait 15-20 seconds doing nothing, then run `window.__qw_test_counts`.
- **Expected:** `renderStack: 0` (or very low and non-repeating). A
  steadily climbing count with no user interaction is the flicker
  regression returning.

### 6.2 No flicker through real interaction
- **Steps:** With the same instrumentation still attached, open the
  duration dropdown, pick a value, move the offset control, select/deselect
  a couple of thermostats.
- **Expected:** `renderStack` still stays at `0` throughout — these UI
  interactions should never trigger a full stack rebuild, only targeted
  tile state updates.

---

## Section 7 — Picker security

### 7.1 A user cannot read/write another user's picker selection
- **Steps:** As one HA user, open the multi-card's device-picker editor and
  select a specific set of devices. As a **different** HA user (or by
  directly calling the picker websocket commands with a spoofed `user_id`
  field in the payload), try to read or overwrite the first user's
  selection by passing their user ID.
- **Expected:** The spoofed `user_id` is ignored — the picker always uses
  `connection.user.id` from the actual authenticated websocket connection,
  never a client-supplied value. The second user cannot see or change the
  first user's saved selection this way.

---

## Section 8 — Config entry options migration & reconfigure

### 8.1 v1 → v2 migration (legacy entries)
- **Setup:** An entry still on config-entry version 1, if one exists (or
  simulate by checking a backup/old install). `call_for_heat_enabled` and
  `track_on_device_changes` should initially live in `entry.data`.
- **Steps:** Restart Home Assistant so migration runs.
- **Expected:** Entry version becomes 2, the two keys move from `data` to
  `options`, and both switches reflect the same on/off state as before
  migration — no behavior change, just a storage relocation.

### 8.2 Reconfigure flow
- **Steps:** Use the integration's Reconfigure option (gear icon on the
  config entry) to flip "Call for Heat enabled" and/or "Track On-Device
  Changes".
- **Expected:** The change takes effect without removing/re-adding the
  entry, and is reflected in both `entry.options` and the corresponding
  switch's live state.

---

## Section 9 — Setup/unload sanity (regression guard)

### 9.1 Clean restart with zero errors
- **Steps:** After *any* change to `__init__.py` specifically, restart Home
  Assistant and immediately check **Settings → System → Logs**, filtered
  for `thermostat_boost`.
- **Expected:** No `Setup failed for custom integration 'thermostat_boost'`
  or similar. This single check would have caught the 2026-11-30
  config-entry-return-value regression (a custom integration on this HA
  version must still return a boolean from `async_setup`,
  `async_setup_entry`, `async_unload_entry`, and `async_migrate_entry` —
  returning `None` silently disables the whole component).

### 9.2 Unload and reload a single entry
- **Steps:** Disable then re-enable a single thermostat's config entry
  (not the whole integration) via Settings → Devices & Services.
- **Expected:** Clean unload (scheduler/snapshots cleaned up, services
  still registered globally since 1.7.0's `async_setup` registration),
  then clean reload with entities back to their correct state.

---

## Section 10 — Restart / offline-expiry survival

The boost timer's end time is persisted to a storage file on every
start/cancel (`TimerRegistry`/`BoostTimer` in `timer_manager.py`), not just
held in memory — these tests confirm that persistence actually round-trips
correctly across a real restart, not just in isolated code review.

### 10.1 Boost survives a normal restart
- **Steps:** Start a boost with a duration long enough to outlast a restart
  (e.g. 10 minutes). Restart Home Assistant (Settings → System → Restart).
  Once it's back up, immediately check the boost state.
- **Expected:** `boost_active` is still `on`, `boost_finish` still shows the
  same end timestamp as before the restart (not reset, not cleared), and
  the countdown on the card continues counting down from roughly where it
  left off (minus however long the restart took). The target temperature
  should still be the boosted value, not reverted.

### 10.2 Boost expires while Home Assistant is restarting (offline-expiry path)
- **Steps:** Start a boost with a short duration (e.g. 20-30 seconds — long
  enough to survive the restart's shutdown phase but short enough to have
  already elapsed by the time HA finishes starting back up). Restart Home
  Assistant. Do not touch anything until it's back up.
- **Expected:** This exercises a distinct code path from a normal live
  expiry — `TimerRegistry.async_get_timer` detects on load that the
  persisted end time is already in the past and immediately calls
  `async_finish(expired_while_offline=True)` during startup, rather than
  waiting for a scheduled callback. Confirm the end result is identical to
  a normal lapse (1.2): `boost_active` → `off`, `boost_finish` →
  `Inactive`, target temperature restored to the exact pre-boost value
  (or scheduler restored, per Section 3, if one was linked). Also check
  **Settings → System → Logs** for any error during this startup finish —
  this path runs very early in integration setup and has more room to hit
  an ordering problem (e.g. a dependency not ready yet) than a finish
  triggered during normal runtime.

### 10.3 Multiple boosts, mixed expiry timing across a restart
- **Steps:** Start boosts on two or more thermostats with different
  durations such that one will have already expired by the time HA
  restarts and comes back up, and another will still have time left.
  Restart Home Assistant.
- **Expected:** The already-expired one finishes via the offline-expiry
  path (10.2) independently of the other, which should simply resume its
  countdown normally (10.1) — one must not affect the other.

---

## Section 11 — Disabled / ghosted UI state

These checks are about the **visual** state shown to the user, not just the
underlying functional outcome — a wrong color/disabled state is exactly the
kind of regression that slips through if only the backend behavior is
tested (this is how today's popup-green-button bug and the flicker bug both
first surfaced). Check actual rendered appearance (color, opacity, cursor),
not just that a click "worked".

### 11.1 Individual popup — Start Boost tile swap
- **Steps:** Open a thermostat's popup with no boost running and the
  duration dropdown on "Select time" (its default/reset state).
- **Expected:** Only the **grey/disabled** "Start Boost" tile is visible —
  not green, no tap action (clicking it does nothing). Then pick any
  duration from the dropdown.
- **Expected:** The grey tile is replaced by the **green**, clickable
  "Start Boost" tile. This swap is driven purely by whether a duration is
  selected (`boostDurationEntityId` state `!=`/`==` "Select time") — the
  temperature/offset slider does NOT gate this tile's color, only its
  duration-selection state does. Confirm the color actually changes, not
  just that starting a boost separately still works.

### 11.2 Individual popup — Start/Cancel tile swap on boost state
- **Steps:** With a duration selected (green Start tile showing), start the
  boost.
- **Expected:** The green "Start Boost" tile and its duration/temperature
  controls are replaced by the red "Cancel Boost" tile plus the countdown
  card. Then cancel or let it lapse.
- **Expected:** Reverts back to the duration-dependent Start Boost tile
  pair from 11.1 (grey, since duration resets to "Select time" on finish).

### 11.3 Multi-card — Start button disabled by duration alone
- **Steps:** On the multi-card, set a nonzero offset and select at least
  one thermostat, but leave duration on "Select time".
- **Expected:** Start tile shows the greyed/disabled visual (reduced
  opacity, `cursor: not-allowed`, a tooltip explaining why) and clicking it
  does nothing (`action: "none"`). Then pick a duration.
- **Expected:** Tile becomes fully opaque/clickable immediately (within the
  50ms debounce window), no stale greyed appearance lingering.

### 11.4 Multi-card — Start button disabled by zero offset alone
- **Steps:** With a duration selected and at least one thermostat selected,
  set the offset slider/control to exactly 0.
- **Expected:** Start tile is disabled (same visual cues as 11.3), even
  though duration and selection are both otherwise valid. Move the offset
  off zero.
- **Expected:** Tile re-enables.

### 11.5 Multi-card — Start button disabled by no thermostats selected
- **Steps:** With a valid duration and nonzero offset, deselect every
  thermostat on the card.
- **Expected:** Start tile is disabled, even though duration and offset are
  both valid. Select at least one thermostat again.
- **Expected:** Tile re-enables.

### 11.6 Multi-card — all three conditions combined
- **Steps:** Start from everything invalid (duration unset, offset 0, no
  selection) and fix the three conditions one at a time, checking the
  tile's visual state after each single change.
- **Expected:** The tile stays disabled until **all three** conditions are
  satisfied simultaneously — fixing only one or two should never enable it
  partway.

### 11.7 Multi-card — Cancel-all disabled state
- **Steps:** With zero boosts active anywhere, check the Cancel-all tile's
  visual state. Start one boost anywhere (any thermostat, any card
  instance), recheck.
- **Expected:** Disabled (greyed, `not-allowed` cursor) with zero active
  boosts; fully enabled the instant any single boost is active, regardless
  of whether that thermostat is selected/visible on this particular card
  instance (consistent with the Cancel-all visibility fix in 2.3).

### 11.8 No stuck/duplicate visual state after rapid changes
- **Steps:** Rapidly toggle the offset between 0 and nonzero, or
  select/deselect thermostats several times in quick succession.
- **Expected:** The tile's final visual state always matches its final
  logical state — no flicker, and no case where it ends up looking enabled
  while actually disabled (or vice versa). This directly exercises the
  `_tileDisabledCache` WeakMap guard and the 50ms debounce together — a
  regression here would mean the cache is suppressing a *needed* update,
  not just skipping redundant ones.

---

## Test log

| Date | Tester | Sections run | Result | Notes |
|------|--------|---------------|--------|-------|
| 2026-11-30 | Ant + agent | 1.1, 1.2, 1.3, 2.1, 2.2, 2.4 | Pass | Initial pass after config-entry-return revert; temperature revert spot-checked exactly (15°C -> 21.5°C -> 15°C) |
| 2026-11-30 | Ant + agent | 10.1, 10.2 | Pass | 10.1: Living Room 10-min boost survived restart with identical end timestamp and boosted target intact. 10.2: Bedroom 20s boost, restarted before expiry, offline-expiry path fired cleanly during startup - exact temperature restore (15°C), no log errors. 10.3 not yet run (requires a longer-running boost left in place to test mixed timing without disrupting it). |
| 2026-11-30 | Ant + agent | 3.1, 3.2, 3.3, 3.4, 3.5, 3.6 (covered by earlier Study/Cellar runs), 4.2 | Pass (4.1 not run - see note) | Kitchen used for 3.1-3.5 (linked scheduler switch.schedule_e971a3). 3.1/3.2: schedule off during boost, restored by the scheduler itself on finish (not a stored-temp restore). 3.3: manual Disable Schedules toggle correctly snapshots/restores the scheduler switch on its own. 3.4: Disable Schedules turned on BEFORE a boost -> boost finish used the direct temperature-restore path and correctly left the scheduler off (manual override honoured, not silently re-enabled). 3.5: turning Disable Schedules off WHILE a boost is active left the scheduler correctly suspended until the boost itself finished, then it restored. 4.2 (Study, Track On-Device Changes on): a user-driven climate.set_temperature change during a boost was correctly NOT overridden (stayed at the user's value). **4.1 (true external/automation-sourced change) could not be exercised from a browser console session** - every call made through an authenticated frontend websocket carries that user's context, so there is no way to produce a context-less state change from here; this path remains code-reviewed only, not live-tested. A real automation or physical device state change would be needed to test it properly. |
| 2026-11-30 | Ant + agent | 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8 | Pass | Individual popup (Bedroom): confirmed grey<->green Start Boost tile swap is driven purely by duration selection (11.1), and Start/Cancel+countdown swap on boost state with schedule toggles correctly greyed during an active boost (11.2). Multi-card (Bedroom/Cellar as subjects): isolated each of the three Start-disable conditions one at a time - duration unset alone (11.3), offset=0 alone (11.4), no selection alone (11.5) - each correctly disabled the tile even with the other two conditions valid; confirmed re-enable once all three satisfied together (11.6). Cancel-all (11.7): correctly disabled with zero active boosts, and correctly ENABLED the instant a boost was started on a thermostat (Study) that was not even toggled on in this card's own selection - confirms the cross-card visibility fix (2.3) holds at the visual/tile level too, not just functionally. Rapid-toggle stress test (11.8): several quick offset/selection toggles produced zero _renderStack calls and the tile's final visual state matched its final logical state exactly - no stuck/mismatched appearance, WeakMap cache not over-suppressing needed updates. |
|  |  |  |  |  |
