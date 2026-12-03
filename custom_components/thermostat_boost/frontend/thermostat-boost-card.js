/* Thermostat Boost Lovelace Card */
(() => {
  const VERSION = "1.7.0";
  const DOMAIN = "thermostat_boost";
  const CARD_TYPE = "thermostat-boost-card";
  const ALL_CARD_TYPE = "thermostat-boost-all-card";
  const CANCEL_ALL_CARD_TYPE = "thermostat-boost-cancel-all-card";
  const INTERNAL_ALL_CARD_TYPE = "thermostat-boost-all-card-internal";
  const INTERNAL_CANCEL_ALL_CARD_TYPE =
    "thermostat-boost-cancel-all-card-internal";
  const CARD_MODE_OVERVIEW = "overview";
  const CARD_MODE_MULTI = "multi_thermostat";
  const CARD_MODE_CANCEL_ALL = "cancel_all";
  const BOOST_TEMP_SUFFIX = "_boost_temperature";
  const BOOST_DURATION_SUFFIX = "_boost_duration";
  const BOOST_ACTIVE_SUFFIX = "_boost_active";
  const BOOST_FINISH_SUFFIX = "_boost_finish";
  const CALL_FOR_HEAT_ENABLED_SUFFIX = "_call_for_heat_enabled";
  const SCHEDULE_OVERRIDE_SUFFIX = "_disable_schedules";
  const CALL_FOR_HEAT_AGGREGATE_ID = "call_for_heat_aggregate";
  const SCHEDULE_SWITCH_LOCK_TOOLTIP =
    "Turning schedules on/off is disabled when either a boost is active or Disable Schedules is on";
  const SCHEDULE_OVERRIDE_LOCK_TOOLTIP =
    "Disable Schedules cannot be changed when a boost is active";
  const DISABLED_TOGGLE_OPACITY = "0.2";
  const DISABLED_BUTTON_OPACITY = "0.45";
  const ALL_BOOST_DISABLED_TOOLTIP =
    "Button disabled until a thermostat is selected and a boost temperature/time are set";
  const ALL_BOOST_CANCEL_DISABLED_TOOLTIP =
    "Button disabled until a thermostat boost is active";
  const DEVICE_PICKER_STORAGE_KEY =
    "thermostat_boost_device_picker_selection";
  const PICKER_WS_GET = `${DOMAIN}/picker/get_selection`;
  const PICKER_WS_SET = `${DOMAIN}/picker/set_selection`;
  const PICKER_WS_ENSURE_KNOWN = `${DOMAIN}/picker/ensure_known_devices`;
  const DEFAULT_PICKER_SCOPE_ID = "default";

  // Returns the backend-recorded "known device ids" baseline for a card
  // scope - devices the card has already shown before. A device id missing
  // from this set is treated as new/unseen, so the card can default it to
  // hidden rather than immediately showing it. On first call for a given
  // scope the backend records whatever device ids are passed in as that
  // scope's permanent baseline; later calls just return the stored baseline
  // unchanged, regardless of what's passed in - so later-added devices stay
  // unknown until the user explicitly enables them via the card editor.
  const ensureKnownDeviceIds = async (hass, scopeId, deviceIds) => {
    if (!hass?.callWS) return new Set(deviceIds);
    try {
      const result = await hass.callWS({
        type: PICKER_WS_ENSURE_KNOWN,
        scope_id: scopeId,
        device_ids: deviceIds,
      });
      const known = Array.isArray(result?.known_device_ids)
        ? result.known_device_ids
        : deviceIds;
      return new Set(known);
    } catch (_err) {
      // On failure, don't hide devices the user can already see - treat
      // everything currently resolved as known/visible.
      return new Set(deviceIds);
    }
  };

  const normalizePickerScopeId = (value) => {
    if (typeof value !== "string") {
      return DEFAULT_PICKER_SCOPE_ID;
    }
    const trimmed = value.trim();
    if (!trimmed) return DEFAULT_PICKER_SCOPE_ID;
    const sanitized = trimmed
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 64);
    return sanitized || DEFAULT_PICKER_SCOPE_ID;
  };

  const computeLabel = (device) =>
    device?.name_by_user || device?.name || device?.id || "Thermostat Boost";

  const findEntityId = (entities, deviceId, suffix, preferredDomain = null) => {
    const matches = entities.filter(
      (entry) => entry.device_id === deviceId && entry.entity_id.endsWith(suffix)
    );
    if (matches.length === 0) return null;
    if (preferredDomain) {
      const preferred = matches.find((entry) =>
        entry.entity_id.startsWith(`${preferredDomain}.`)
      );
      if (preferred) return preferred.entity_id;
    }
    const match = matches[0];
    return match ? match.entity_id : null;
  };

  const findThermostatEntityId = (device) => {
    const identifiers = device?.identifiers || [];
    for (const identifier of identifiers) {
      if (identifier[0] === DOMAIN) {
        return identifier[1];
      }
    }
    return null;
  };

  // Boost duration dropdown options (label -> minutes). Must match const.py.
  const DURATION_OPTION_NONE = "Select time";
  const DURATION_OPTIONS = [
    [DURATION_OPTION_NONE, 0],
    ["30 mins", 30],
    ["1 hour", 60],
    ["2 hours", 120],
    ["4 hours", 240],
    ["8 hours", 480],
    ["12 hours", 720],
    ["1 day", 1440],
    ["2 days", 2880],
    ["5 days", 7200],
    ["1 week", 10080],
    ["2 weeks", 20160],
    ["4 weeks", 40320],
  ];
  const DURATION_OPTION_LABELS = DURATION_OPTIONS.map(([label]) => label);
  const durationOptionMinutes = (option) => {
    const match = DURATION_OPTIONS.find(([label]) => label === option);
    return match ? match[1] : 0;
  };

  // hh:mm:ss, or dd:hh:mm:ss when at least one day remains.
  const formatRemaining = (totalSeconds) => {
    let remaining = Math.max(0, Math.floor(totalSeconds));
    const days = Math.floor(remaining / 86400);
    remaining -= days * 86400;
    const hours = Math.floor(remaining / 3600);
    remaining -= hours * 3600;
    const minutes = Math.floor(remaining / 60);
    const seconds = remaining - minutes * 60;
    const pad = (n) => String(n).padStart(2, "0");
    const parts = [pad(hours), pad(minutes), pad(seconds)];
    if (days > 0) parts.unshift(pad(days));
    return parts.join(":");
  };

  const parseTimestamp = (value) => {
    if (!value || typeof value !== "string") return NaN;
    let iso = value.trim();
    if (iso.includes(" ") && !iso.includes("T")) {
      iso = iso.replace(" ", "T");
    }
    iso = iso.replace(/(\.\d{3})\d+/, "$1");
    let parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
      parsed = Date.parse(value);
    }
    return parsed;
  };

  class ThermostatBoostCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._config = null;
      this._resolved = null;
      this._resolving = null;
      this._hass = null;
      this._helpers = null;
      this._bubbleHeaderCard = null;
      this._bubbleHeaderConfig = null;
      this._mainStack = null;
      this._mainStackConfig = null;
      this._modeCard = null;
      this._modeCardType = null;
      this._modeCardConfigKey = null;
      this._schedulerLockRefreshTimer = null;
      this._pendingScheduleOverrideLockUntil = 0;
      this._lastBoostActiveState = null;
      this._popupHash = null;

      const style = document.createElement("style");
      style.textContent = `
        .stack {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .message {
          padding: 12px;
          color: var(--secondary-text-color);
        }
      `;

      this._root = document.createElement("div");
      this._root.classList.add("stack");

      this._message = document.createElement("div");
      this._message.classList.add("message");

      this.shadowRoot.append(style, this._root);
      this._root.addEventListener(
        "click",
        (ev) => this._handleSchedulerLockEvent(ev),
        true
      );
      this._root.addEventListener(
        "pointerdown",
        (ev) => this._handleSchedulerLockEvent(ev),
        true
      );
      this._root.addEventListener(
        "keydown",
        (ev) => this._handleSchedulerLockEvent(ev),
        true
      );
      this._root.addEventListener(
        "mousemove",
        (ev) => this._handleSchedulerLockHover(ev),
        true
      );
    }

    static getConfigElement() {
      return document.createElement("thermostat-boost-card-editor");
    }

    static getStubConfig() {
      return {
        type: `custom:${CARD_TYPE}`,
      };
    }

    getCardSize() {
      const mode = this._getCardMode();
      if (mode === CARD_MODE_CANCEL_ALL) return 1;
      if (mode === CARD_MODE_MULTI) return 4;
      if (mode === CARD_MODE_OVERVIEW) return 4;
      return 1;
    }

    setConfig(config) {
      this._config = {
        type: `custom:${CARD_TYPE}`,
        ...(config || {}),
      };
      window.__thermostatBoostCardLastConfig = this._config;
      this._resolved = null;
      this._resolving = null;
      this._lastBoostActiveState = null;
      this._popupHash = null;
      this._modeCard = null;
      this._modeCardType = null;
      this._modeCardConfigKey = null;
      this._root.innerHTML = "";
      this._root.appendChild(this._message);
      this._renderCurrentMode();
    }

    set hass(hass) {
      this._hass = hass;
      const mode = this._getCardMode();
      if (mode === CARD_MODE_MULTI || mode === CARD_MODE_CANCEL_ALL) {
        this._renderCurrentMode();
        return;
      }
      const boostActiveEntityId = this._resolved?.boostActiveEntityId;
      const nextBoostActiveState = boostActiveEntityId
        ? this._hass?.states?.[boostActiveEntityId]?.state ?? null
        : null;
      const boostActiveChanged =
        Boolean(boostActiveEntityId) &&
        nextBoostActiveState !== this._lastBoostActiveState;
      this._lastBoostActiveState = nextBoostActiveState;

      if (boostActiveChanged && this._resolved) {
        if (!this._isPopupOpen()) {
          this._renderCards(this._resolved);
          return;
        }
      }
      if (this._bubbleHeaderCard) this._bubbleHeaderCard.hass = hass;
      if (this._mainStack) this._mainStack.hass = hass;
      this._applySchedulerLockState();
      this._ensureResolved();
    }

    disconnectedCallback() {
      if (this._schedulerLockRefreshTimer) {
        clearTimeout(this._schedulerLockRefreshTimer);
        this._schedulerLockRefreshTimer = null;
      }
      if (this._bubbleHeaderCard?.timer) {
        clearInterval(this._bubbleHeaderCard.timer);
        this._bubbleHeaderCard.timer = null;
      }
    }

    _setMessage(text) {
      this._message.textContent = text;
    }

    _getCardMode() {
      const mode = this._config?.card_mode;
      if (typeof mode === "string" && mode.trim()) {
        return mode.trim();
      }
      if (this._config?.device_id || this._config?.entity_id) {
        return CARD_MODE_OVERVIEW;
      }
      return "";
    }

    _clearOverviewRenderState() {
      if (this._schedulerLockRefreshTimer) {
        clearTimeout(this._schedulerLockRefreshTimer);
        this._schedulerLockRefreshTimer = null;
      }
      if (this._bubbleHeaderCard?.timer) {
        clearInterval(this._bubbleHeaderCard.timer);
        this._bubbleHeaderCard.timer = null;
      }
      this._bubbleHeaderCard = null;
      this._bubbleHeaderConfig = null;
      this._mainStack = null;
      this._mainStackConfig = null;
      this._resolved = null;
      this._resolving = null;
      this._lastBoostActiveState = null;
      this._popupHash = null;
    }

    _renderCurrentMode() {
      const mode = this._getCardMode();

      if (mode === CARD_MODE_MULTI || mode === CARD_MODE_CANCEL_ALL) {
        this._clearOverviewRenderState();
        this._renderDelegatedMode(mode);
        return;
      }
      this._modeCard = null;
      this._modeCardType = null;
      this._modeCardConfigKey = null;

      if (!this._hass) {
        this._root.innerHTML = "";
        this._root.appendChild(this._message);
        this._setMessage("Waiting for Home Assistant...");
        return;
      }

      if (mode !== CARD_MODE_OVERVIEW) {
        this._clearOverviewRenderState();
        this._root.innerHTML = "";
        this._root.appendChild(this._message);
        this._setMessage("Choose which Thermostat Boost card to display.");
        return;
      }

      if (!this._config?.device_id && !this._config?.entity_id) {
        this._clearOverviewRenderState();
        this._root.innerHTML = "";
        this._root.appendChild(this._message);
        this._setMessage("Choose a thermostat to display in this card.");
        return;
      }

      this._ensureResolved();
    }

    _renderDelegatedMode(mode) {
      if (!this._hass) {
        this._root.innerHTML = "";
        this._root.appendChild(this._message);
        this._setMessage("Waiting for Home Assistant...");
        return;
      }

      const modeKey = mode === CARD_MODE_MULTI ? CARD_MODE_MULTI : CARD_MODE_CANCEL_ALL;
      const delegatedConfig = this._buildDelegatedModeConfig(mode);
      const delegatedConfigKey = JSON.stringify(delegatedConfig);
      if (this._modeCardType !== modeKey || !this._modeCard) {
        this._root.innerHTML = "";
        const nextCard = document.createElement(
          mode === CARD_MODE_MULTI
            ? INTERNAL_ALL_CARD_TYPE
            : INTERNAL_CANCEL_ALL_CARD_TYPE
        );
        if (typeof nextCard.setConfig === "function") {
          nextCard.setConfig(delegatedConfig);
        }
        this._modeCard = nextCard;
        this._modeCardType = modeKey;
        this._modeCardConfigKey = delegatedConfigKey;
        this._root.append(nextCard);
      } else if (!this._root.contains(this._modeCard)) {
        this._root.innerHTML = "";
        this._root.append(this._modeCard);
      }
      if (
        this._modeCard &&
        typeof this._modeCard.setConfig === "function" &&
        this._modeCardConfigKey !== delegatedConfigKey
      ) {
        this._modeCard.setConfig(delegatedConfig);
        this._modeCardConfigKey = delegatedConfigKey;
      }
      if (this._hass && this._modeCard) {
        this._modeCard.hass = this._hass;
      }
    }

    _buildDelegatedModeConfig(mode) {
      const config = {};
      if (mode !== CARD_MODE_MULTI) {
        return config;
      }
      if (this._config?.multi_selection && typeof this._config.multi_selection === "object") {
        config.multi_selection = this._config.multi_selection;
      }
      if (typeof this._config?.selection_scope_id === "string") {
        config.selection_scope_id = this._config.selection_scope_id;
      }
      return config;
    }

    async _ensureResolved() {
      if (!this._hass) return;
      if (this._getCardMode() !== CARD_MODE_OVERVIEW) return;
      if (!this._config?.device_id && !this._config?.entity_id) return;
      if (this._resolved || this._resolving) return;

      this._resolving = this._config.device_id
        ? this._resolveFromDeviceId(this._hass, this._config.device_id)
        : this._resolveFromEntityId(this._hass, this._config.entity_id);
      const resolved = await this._resolving;
      this._resolving = null;

      if (!resolved) {
        this._setMessage("Unable to resolve the selected boost device.");
        window.__thermostatBoostCardLastResolved = null;
        return;
      }

      if (!resolved.thermostatEntityId) {
        this._setMessage("No linked thermostat found for this boost device.");
        return;
      }

      this._resolved = resolved;
      this._lastBoostActiveState = this._hass?.states?.[
        resolved.boostActiveEntityId
      ]?.state ?? null;
      window.__thermostatBoostCardLastResolved = resolved;
      this._renderCards(resolved);
    }

    async _resolveFromEntityId(hass, entityId) {
      const entities = await hass.callWS({
        type: "config/entity_registry/list",
      });
      const entry = entities.find((item) => item.entity_id === entityId);
      if (!entry || !entry.device_id) return null;
      return this._resolveFromDeviceId(hass, entry.device_id, entities);
    }

    async _resolveFromDeviceId(hass, deviceId, entities = null) {
      const [devices, entityList] = await Promise.all([
        hass.callWS({ type: "config/device_registry/list" }),
        entities ? Promise.resolve(entities) : hass.callWS({ type: "config/entity_registry/list" }),
      ]);

      const device = devices.find((entry) => entry.id === deviceId);
      if (!device) return null;

      return {
        deviceId: deviceId,
        label: computeLabel(device),
        thermostatEntityId: findThermostatEntityId(device),
        boostTemperatureEntityId: findEntityId(
          entityList,
          deviceId,
          BOOST_TEMP_SUFFIX
        ),
        boostDurationEntityId: findEntityId(
          entityList,
          deviceId,
          BOOST_DURATION_SUFFIX,
          "select"
        ),
        boostActiveEntityId: findEntityId(
          entityList,
          deviceId,
          BOOST_ACTIVE_SUFFIX,
          "binary_sensor"
        ),
        boostFinishEntityId: findEntityId(
          entityList,
          deviceId,
          BOOST_FINISH_SUFFIX
        ),
        callForHeatEnabledEntityId: findEntityId(
          entityList,
          deviceId,
          CALL_FOR_HEAT_ENABLED_SUFFIX
        ),
        scheduleOverrideEntityId: findEntityId(
          entityList,
          deviceId,
          SCHEDULE_OVERRIDE_SUFFIX
        ),
      };
    }

    _renderCards(resolved) {
      if (this._bubbleHeaderCard?.timer) {
        clearInterval(this._bubbleHeaderCard.timer);
        this._bubbleHeaderCard.timer = null;
      }
      const cards = [];

      const navSlug = (resolved.label || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const navAnchor = navSlug ? `#${navSlug}_detail` : "#detail";
      this._popupHash = navAnchor;
      const useSchedulerComponentCard =
        this._config?.use_scheduler_component_card !== false;
      const showInlinePopupPreview = this._isInCardEditorPreview();
      const hasScheduleOverrideButton =
        useSchedulerComponentCard && Boolean(resolved.scheduleOverrideEntityId);
      const countdownSubButtonClass = hasScheduleOverrideButton
        ? ".bubble-sub-button-2"
        : ".bubble-sub-button-1";
      const heatingSubButtonClass = hasScheduleOverrideButton
        ? ".bubble-sub-button-4"
        : ".bubble-sub-button-3";
      const headerSubButtons = [];
      if (hasScheduleOverrideButton) {
        headerSubButtons.push({
          entity: resolved.scheduleOverrideEntityId,
          icon: "mdi:grid-off",
          show_background: true,
          state_background: false,
          tap_action: {
            action: "navigate",
            navigation_path: navAnchor,
          },
          visibility: [
            {
              condition: "state",
              entity: resolved.scheduleOverrideEntityId,
              state: "on",
            },
          ],
          fill_width: false,
        });
      }
      headerSubButtons.push(
        {
          entity: resolved.boostFinishEntityId,
          name: "-",
          show_name: true,
          show_state: false,
          icon: "mdi:rocket-launch",
          show_background: true,
          tap_action: {
            action: "navigate",
            navigation_path: navAnchor,
          },
          visibility: [
            {
              condition: "state",
              entity: resolved.boostActiveEntityId,
              state: "on",
            },
          ],
          fill_width: false,
        },
        {
          entity: resolved.thermostatEntityId,
          show_attribute: true,
          attribute: "temperature",
          show_icon: true,
          state_background: false,
          icon: "mdi:bullseye-arrow",
          tap_action: {
            action: "navigate",
            navigation_path: navAnchor,
          },
          fill_width: false,
          width: 79,
        },
        {
          icon: "mdi:fire",
          tap_action: {
            action: "navigate",
            url_path: navAnchor,
            navigation_path: navAnchor,
          },
          state_background: true,
        }
      );

      this._bubbleHeaderConfig = {
        type: "custom:bubble-card",
        card_type: "button",
        button_type: "state",
        name: resolved.label || "Thermostat",
        tap_action: {
          action: "navigate",
          navigation_path: navAnchor,
        },
        button_action: {
          tap_action: {
            action: "navigate",
            navigation_path: navAnchor,
          },
        },
        entity: resolved.thermostatEntityId,
        show_attribute: true,
        attribute: "current_temperature",
        show_state: false,
        //icon: "mdi:home-thermometer",
        sub_button: {
          main: headerSubButtons,
          bottom: [],
        },
        styles: `
          \${(() => {
            const selector =
              '${countdownSubButtonClass} .bubble-sub-button-name-container';
            let container = card.querySelector(selector);
            if (!container) return '';

            const normalizeDate = (value) => {
              if (!value || typeof value !== 'string') return null;
              let text = value.trim();
              if (text.includes(' ') && !text.includes('T')) {
                text = text.replace(' ', 'T');
              }
              text = text.replace(/(\\.\\d{3})\\d+/, '$1');
              const parsed = new Date(text);
              if (!Number.isNaN(parsed.valueOf())) return parsed;
              const fallback = new Date(value);
              return Number.isNaN(fallback.valueOf()) ? null : fallback;
            };

            const update = () => {
              const currentHass =
                document.querySelector('home-assistant')?.hass ||
                card.hass ||
                hass;
              if (!currentHass) return;
              if (!container || !container.isConnected) {
                container = card.querySelector(selector);
              }
              if (!container) return;
              const activeEntity = currentHass.states['${resolved.boostActiveEntityId}'];
              const isActive = activeEntity?.state === 'on';
              if (!isActive) {
                container.innerText = 'Inactive';
                return;
              }
              const finishEntity = currentHass.states['${resolved.boostFinishEntityId}'];
              const endIso =
                finishEntity?.state ||
                finishEntity?.attributes?.end_time ||
                null;
              const endTime = normalizeDate(endIso);
              if (!endTime) {
                container.innerText = 'Inactive';
                return;
              }
              const now = new Date();
              let remainingSec = Math.max(0, Math.floor((endTime - now) / 1000));
              const days = Math.floor(remainingSec / 86400);
              remainingSec -= days * 86400;
              const hours = Math.floor(remainingSec / 3600);
              remainingSec -= hours * 3600;
              const minutes = Math.floor(remainingSec / 60);
              const seconds = remainingSec - minutes * 60;
              const pad = (n) => String(n).padStart(2, '0');
              const parts = [pad(hours), pad(minutes), pad(seconds)];
              if (days > 0) parts.unshift(pad(days));
              container.innerText = parts.join(':');
            };

            if (!card.timer) {
              card.timer = setInterval(update, 1000);
            }
            update();
            return '';
          })()}
          ${countdownSubButtonClass} .bubble-name {
            font-size: 11px;
            line-height: 1.1;
          }
          ${heatingSubButtonClass} {
            background-color: \${hass.states['${resolved.thermostatEntityId}']?.attributes?.hvac_action === 'heating'
              ? 'var(--state-climate-heat-color)'
              : 'var(--card-background-color)'} !important;
          }
        `,
        slider_fill_orientation: "left",
        slider_value_position: "right",
      };

      const popupCards = [];

      popupCards.push({
        type: "thermostat",
        entity: resolved.thermostatEntityId,
        name: resolved.label || "Thermostat",
        show_current_as_primary: true,
        features: [
          {
            type: "climate-hvac-modes",
            style: "icons",
          },
          {
            type: "climate-preset-modes",
            style: "dropdown",
          },
        ],
      });

      popupCards.push({
        type: "heading",
        icon: "mdi:rocket-launch",
        heading_style: "title",
        heading: "Boost",
      });

      // Cards sit directly in the pop-up (section-style layout): width comes
      // from grid_options and show/hide from per-card visibility rules.
      const boostOff = {
        condition: "state",
        entity: resolved.boostActiveEntityId,
        state: "off",
      };
      const boostOn = {
        condition: "state",
        entity: resolved.boostActiveEntityId,
        state: "on",
      };

      if (resolved.boostTemperatureEntityId) {
        popupCards.push({
          type: "tile",
          entity: resolved.boostTemperatureEntityId,
          name: "Temperature",
          vertical: false,
          tap_action: { action: "none" },
          features: [{ type: "numeric-input", style: "slider" }],
          features_position: "bottom",
          grid_options: { columns: 6 },
          visibility: [boostOff],
        });
      }

      if (resolved.boostDurationEntityId) {
        popupCards.push({
          type: "tile",
          entity: resolved.boostDurationEntityId,
          name: "Duration",
          hide_state: true,
          vertical: false,
          tap_action: { action: "none" },
          features: [{ type: "select-options" }],
          features_position: "bottom",
          grid_options: { columns: 6 },
          visibility: [boostOff],
        });
      }

      if (resolved.boostActiveEntityId && resolved.boostFinishEntityId) {
        const finishAction = {
          action: "perform-action",
          perform_action: `${DOMAIN}.finish_boost`,
          data: { device_id: resolved.deviceId },
        };
        popupCards.push(
          {
            type: "tile",
            entity: resolved.boostFinishEntityId,
            tap_action: finishAction,
            icon_tap_action: finishAction,
            color: "red",
            name: "Cancel Boost",
            hide_state: true,
            icon: "mdi:rocket",
            grid_options: { columns: 6 },
            visibility: [boostOn],
          },
          {
            type: "custom:thermostat-boost-countdown",
            entity: resolved.boostFinishEntityId,
            name: "Boost Time",
            icon: "mdi:timer",
            grid_options: { columns: 6 },
            visibility: [boostOn],
          }
        );
      }

      if (resolved.boostDurationEntityId && resolved.boostFinishEntityId) {
        // Two Start Boost tiles: an active one shown once a duration is chosen,
        // and a greyed-out one (no action) while the dropdown is "Select time".
        const startAction = {
          action: "perform-action",
          perform_action: `${DOMAIN}.start_boost`,
          data: { device_id: resolved.deviceId },
        };
        const startTileBase = {
          type: "tile",
          name: "Start Boost",
          hide_state: true,
          vertical: false,
          icon: "mdi:rocket-launch",
          // Uses the boost finish sensor as the tile entity. When no boost is
          // running its state is "inactive" (a custom unrecognised string), which
          // keeps the tile in a neutral state where the color override (green /
          // disabled) applies as a static accent. SensorDeviceClass.TIMESTAMP is
          // preserved on the entity; native_value is "inactive" rather than None
          // so the tile doesn't see HA's recognised "unknown" inactive state,
          // which would suppress the color override.
          entity: resolved.boostFinishEntityId,
          hold_action: { action: "none" },
          double_tap_action: { action: "none" },
          grid_options: { columns: "full" },
        };
        popupCards.push(
          {
            ...startTileBase,
            color: "green",
            tap_action: startAction,
            icon_tap_action: startAction,
            visibility: [
              boostOff,
              {
                condition: "state",
                entity: resolved.boostDurationEntityId,
                state_not: DURATION_OPTION_NONE,
              },
            ],
          },
          {
            ...startTileBase,
            color: "disabled",
            tap_action: { action: "none" },
            icon_tap_action: { action: "none" },
            visibility: [
              boostOff,
              {
                condition: "state",
                entity: resolved.boostDurationEntityId,
                state: DURATION_OPTION_NONE,
              },
            ],
          }
        );
      }

      if (useSchedulerComponentCard && resolved.scheduleOverrideEntityId) {
        popupCards.push({
          type: "tile",
          entity: resolved.scheduleOverrideEntityId,
          name: "Disable Schedules",
          icon: "mdi:grid-off",
          hide_state: true,
          features_position: "inline",
          tap_action: {
            action: "none",
          },
          icon_tap_action: {
            action: "none",
          },
          features: [
            {
              type: "toggle",
            },
          ],
          grid_options: { columns: "full" },
        });
      }

      if (useSchedulerComponentCard && resolved.thermostatEntityId) {
        popupCards.push({
          type: "custom:scheduler-card",
          include: [resolved.thermostatEntityId],
          display_options: {
            primary_info: "{entity}",
            secondary_info: ["days"],
            icon: "entity",
          },
          discover_existing: false,
          columns: 180,
          rows: "auto",
          title: false,
          default_editor: "scheme",
          grid_options: { columns: "full" },
        });
      }

      if (!showInlinePopupPreview) {
        cards.push({
          type: "custom:bubble-card",
          card_type: "pop-up",
          hash: navAnchor,
          name: resolved.label || "Thermostat",
          icon: "mdi:home-thermometer",
          show_header: true,
          button_type: "name",
          popup_style: "classic",
          card_layout: "large",
          sub_button: {
            main: [],
            bottom: [],
          },
          cards: popupCards,
          styles: `
            \${(() => {
              const thermostatState = hass.states['${resolved.thermostatEntityId}'];
              const thermostatIcon = thermostatState?.attributes?.icon || 'mdi:home-thermometer';
              const headerIcon =
                card.querySelector('.bubble-header .bubble-icon ha-icon') ||
                card.querySelector('.bubble-header .bubble-icon');
              if (!headerIcon) return '';
              if ('icon' in headerIcon) {
                headerIcon.icon = thermostatIcon;
              } else {
                headerIcon.setAttribute('icon', thermostatIcon);
              }
              return '';
            })()}
          `,
          slider_fill_orientation: "left",
          slider_value_position: "right",
        });
      } else {
        cards.push({
          type: "heading",
          icon: "mdi:card-text-outline",
          heading_style: "title",
          heading: "Popup preview",
        });
        cards.push(...this._buildPreviewPopupCards(popupCards));
      }

      this._mainStackConfig = {
        type: "vertical-stack",
        cards,
      };
      this._ensureMainStack();
    }

    // The editor preview has no Bubble pop-up, so its cards sit in a plain
    // vertical-stack, which ignores grid_options. Pair up consecutive
    // half-width cards with identical visibility into a 2-column grid so the
    // preview matches the dashboard layout. The real pop-up is unaffected.
    _buildPreviewPopupCards(popupCards) {
      const isHalf = (card) => card?.grid_options?.columns === 6;
      const sameVisibility = (a, b) =>
        JSON.stringify(a?.visibility || []) === JSON.stringify(b?.visibility || []);
      const result = [];
      for (let i = 0; i < popupCards.length; i += 1) {
        const card = popupCards[i];
        const next = popupCards[i + 1];
        if (isHalf(card) && isHalf(next) && sameVisibility(card, next)) {
          const strip = ({ visibility, grid_options, ...rest }) => rest;
          const grid = {
            type: "grid",
            columns: 2,
            square: false,
            cards: [strip(card), strip(next)],
          };
          if (card.visibility) grid.visibility = card.visibility;
          result.push(grid);
          i += 1;
          continue;
        }
        result.push(card);
      }
      return result;
    }

    _isPopupOpen() {
      if (!this._popupHash) return false;
      try {
        return window?.location?.hash === this._popupHash;
      } catch (_err) {
        return false;
      }
    }

    async _getCardHelpers() {
      if (this._helpers) return this._helpers;
      if (!window.loadCardHelpers) return null;
      this._helpers = await window.loadCardHelpers();
      return this._helpers;
    }
    async _ensureMainStack() {
      if (!this._mainStackConfig) return;
      const helpers = await this._getCardHelpers();
      if (!helpers) return;
      const stackCard = await helpers.createCardElement(this._mainStackConfig);
      const bubbleCard = this._bubbleHeaderConfig
        ? await helpers.createCardElement(this._bubbleHeaderConfig)
        : null;
      this._root.innerHTML = "";
      if (bubbleCard) {
        this._root.append(bubbleCard);
        this._bubbleHeaderCard = bubbleCard;
        if (this._hass) this._bubbleHeaderCard.hass = this._hass;
      }
      if (this._hass) stackCard.hass = this._hass;
      this._root.append(stackCard);
      this._mainStack = stackCard;
      this._scheduleSchedulerLockRefresh();
    }

    _isScheduleOverrideOn() {
      const entityId = this._resolved?.scheduleOverrideEntityId;
      if (!entityId || !this._hass) return false;
      const stateOn = this._hass.states?.[entityId]?.state === "on";
      if (stateOn) {
        this._pendingScheduleOverrideLockUntil = 0;
        return true;
      }
      return Date.now() < this._pendingScheduleOverrideLockUntil;
    }

    _isBoostActive() {
      const entityId = this._resolved?.boostActiveEntityId;
      if (!entityId || !this._hass) return false;
      return this._hass.states?.[entityId]?.state === "on";
    }

    _isInCardEditorPreview() {
      const editorTags = new Set([
        "hui-dialog-create-card",
        "hui-dialog-edit-card",
        "hui-dialog-edit-dashboard-card",
        "hui-dialog-create",
        "hui-card-picker",
        "hui-card-preview",
        "hui-card-element-editor",
      ]);
      let node = this;
      while (node) {
        const tag = node?.tagName?.toLowerCase?.();
        if (tag && editorTags.has(tag)) {
          return true;
        }
        node = node.parentNode || node.host || null;
      }
      return false;
    }

    _useSchedulerComponentCard() {
      return this._config?.use_scheduler_component_card !== false;
    }

    _isSchedulerSwitchLockActive() {
      if (!this._useSchedulerComponentCard()) return false;
      return this._isBoostActive() || this._isScheduleOverrideOn();
    }

    _pathContainsEntity(path, entityId) {
      if (!entityId) return false;
      return path.some((node) => {
        const tag = node?.tagName?.toLowerCase?.();
        if (tag === "hui-toggle-entity-row") {
          return (
            node?.config?.entity === entityId ||
            node?.entityId === entityId
          );
        }
        if (node?.entity === entityId) return true;
        if (node?.config?.entity === entityId) return true;
        if (node?._config?.entity === entityId) return true;
        if (node?.config?.entity === entityId) return true;
        if (node?.entityId === entityId) return true;
        if (typeof node?.getAttribute === "function") {
          return (
            node.getAttribute("entity") === entityId ||
            node.getAttribute("data-entity") === entityId ||
            node.getAttribute("data-entity-id") === entityId
          );
        }
        return false;
      });
    }

    _toggleMatchesEntity(toggleNode, entityId) {
      if (!toggleNode || !entityId) return false;
      let current = toggleNode;
      while (current) {
        if (this._pathContainsEntity([current], entityId)) {
          return true;
        }
        if (current.host && this._pathContainsEntity([current.host], entityId)) {
          return true;
        }
        current = current.parentNode || current.host || null;
      }
      return false;
    }

    _handleSchedulerLockEvent(ev) {
      if (!this._useSchedulerComponentCard()) return;
      this._noteScheduleOverrideIntent(ev);
      this._handleSchedulerLockClick(ev);
    }

    _noteScheduleOverrideIntent(ev) {
      if (!this._useSchedulerComponentCard()) return;
      const entityId = this._resolved?.scheduleOverrideEntityId;
      if (!entityId || !this._hass) return;
      if (this._hass.states?.[entityId]?.state === "on") {
        this._pendingScheduleOverrideLockUntil = 0;
        return;
      }

      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
      const clickedOverrideRow = this._pathContainsEntity(path, entityId);
      if (!clickedOverrideRow) return;

      this._pendingScheduleOverrideLockUntil = Date.now() + 1500;
      this._applySchedulerLockState();
    }

    _handleSchedulerLockClick(ev) {
      if (!this._useSchedulerComponentCard()) return;
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
      const toggleSelector =
        "ha-switch, mwc-switch, .switch, [role='switch'], input[type='checkbox']";
      const toggleNode = path.find((node) => node?.matches?.(toggleSelector));
      const onToggle = Boolean(toggleNode);
      if (!onToggle) return;

      const scheduleOverrideEntityId = this._resolved?.scheduleOverrideEntityId;
      const onScheduleOverrideToggle =
        this._pathContainsEntity(path, scheduleOverrideEntityId) ||
        this._toggleMatchesEntity(toggleNode, scheduleOverrideEntityId);
      if (onScheduleOverrideToggle) {
        if (!this._isBoostActive()) return;
        if (toggleNode?.style) {
          toggleNode.style.cursor = "not-allowed";
        }
        toggleNode?.setAttribute?.("title", SCHEDULE_OVERRIDE_LOCK_TOOLTIP);
      } else {
        if (!this._isSchedulerSwitchLockActive()) return;
        const inSchedulerCard = path.some(
          (node) => node?.tagName?.toLowerCase?.() === "scheduler-card"
        );
        if (!inSchedulerCard) return;
        if (toggleNode?.style) {
          toggleNode.style.cursor = "not-allowed";
        }
        toggleNode?.setAttribute?.("title", SCHEDULE_SWITCH_LOCK_TOOLTIP);
      }

      if (ev.type === "keydown") {
        const key = ev.key || "";
        if (key === "Tab" || key === "Escape") return;
      }

      this._clearSchedulerCardFocus(path);

      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") {
        ev.stopImmediatePropagation();
      }
    }

    _clearSchedulerCardFocus(path = null) {
      const active =
        this.shadowRoot?.activeElement ||
        document.activeElement ||
        null;
      if (active && typeof active.blur === "function") {
        active.blur();
      }

      const nodes = Array.isArray(path) ? path : [];
      for (const node of nodes) {
        if (typeof node?.blur === "function") {
          node.blur();
        }
      }
    }

    _handleSchedulerLockHover(ev) {
      if (!this._useSchedulerComponentCard()) {
        this.style.cursor = "";
        return;
      }
      const toggleSelector =
        "ha-switch, mwc-switch, .switch, [role='switch'], input[type='checkbox']";
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
      const toggleNode = path.find((node) => node?.matches?.(toggleSelector));
      if (!toggleNode) {
        this.style.cursor = "";
        return;
      }

      const onScheduleOverrideToggle = this._pathContainsEntity(
        path,
        this._resolved?.scheduleOverrideEntityId
      ) || this._toggleMatchesEntity(
        toggleNode,
        this._resolved?.scheduleOverrideEntityId
      );
      if (onScheduleOverrideToggle) {
        const lockOverride = this._isBoostActive();
        if (toggleNode?.style) {
          toggleNode.style.cursor = lockOverride ? "not-allowed" : "";
        }
        if (lockOverride) {
          toggleNode.setAttribute("title", SCHEDULE_OVERRIDE_LOCK_TOOLTIP);
        } else {
          toggleNode.removeAttribute("title");
        }
        this.style.cursor = lockOverride ? "not-allowed" : "";
        return;
      }

      if (!this._isSchedulerSwitchLockActive()) {
        this.style.cursor = "";
        return;
      }
      const inSchedulerCard = path.some(
        (node) => node?.tagName?.toLowerCase?.() === "scheduler-card"
      );
      if (!inSchedulerCard) {
        this.style.cursor = "";
        return;
      }

      if (toggleNode?.style) {
        toggleNode.style.cursor = "not-allowed";
      }
      toggleNode?.setAttribute?.("title", SCHEDULE_SWITCH_LOCK_TOOLTIP);
      this.style.cursor = toggleNode ? "not-allowed" : "";
    }

    _scheduleSchedulerLockRefresh() {
      this._applySchedulerLockState();
      if (this._schedulerLockRefreshTimer) {
        clearTimeout(this._schedulerLockRefreshTimer);
      }
      // Re-apply a few times because scheduler-card internals can mount asynchronously.
      this._schedulerLockRefreshTimer = setTimeout(() => {
        this._applySchedulerLockState();
      }, 100);
      setTimeout(() => {
        this._applySchedulerLockState();
      }, 300);
      setTimeout(() => {
        this._applySchedulerLockState();
      }, 800);
    }

    _applySchedulerLockState() {
      if (!this._useSchedulerComponentCard()) {
        this.style.cursor = "";
        return;
      }
      const schedulerCards = this._queryDeepAll("scheduler-card");
      const lock = this._isSchedulerSwitchLockActive();
      for (const schedulerCard of schedulerCards) {
        const toggles = this._queryDeepAllFrom(
          schedulerCard,
          "ha-switch, mwc-switch, .switch, [role='switch'], input[type='checkbox']"
        );
        schedulerCard.style.pointerEvents = "";
        toggles.forEach((toggle) => {
          toggle.style.pointerEvents = "";
          toggle.style.cursor = lock ? "not-allowed" : "";
          this._setMdcSwitchOpacity(toggle, lock);
          if (lock) {
            toggle.setAttribute("title", SCHEDULE_SWITCH_LOCK_TOOLTIP);
          } else {
            toggle.removeAttribute("title");
          }
          if (lock && typeof toggle.blur === "function") toggle.blur();
        });
      }

      const overrideToggleLock = this._isBoostActive();
      const overrideEntityId = this._resolved?.scheduleOverrideEntityId;
      const allToggles = this._queryDeepAll(
        "ha-switch, mwc-switch, .switch, [role='switch'], input[type='checkbox']"
      );
      allToggles.forEach((toggle) => {
        const parentPath = [];
        let node = toggle;
        while (node) {
          parentPath.push(node);
          node = node.parentNode || node.host || null;
        }
        if (
          !this._pathContainsEntity(parentPath, overrideEntityId) &&
          !this._toggleMatchesEntity(toggle, overrideEntityId)
        ) {
          return;
        }
        toggle.style.pointerEvents = "";
        toggle.style.cursor = overrideToggleLock ? "not-allowed" : "";
        this._setMdcSwitchOpacity(toggle, overrideToggleLock);
        if (overrideToggleLock) {
          toggle.setAttribute("title", SCHEDULE_OVERRIDE_LOCK_TOOLTIP);
          if (typeof toggle.blur === "function") toggle.blur();
        } else {
          toggle.removeAttribute("title");
        }
      });
    }

    _setMdcSwitchOpacity(toggle, locked) {
      const opacity = locked ? DISABLED_TOGGLE_OPACITY : "";
      const switchVisual = this._findSwitchVisualTarget(toggle) || toggle;
      if (switchVisual?.style) {
        switchVisual.style.opacity = opacity;
      }
      const innerSwitch = switchVisual?.shadowRoot?.querySelector?.(".switch");
      if (innerSwitch?.style) {
        innerSwitch.style.opacity = opacity;
      }
    }

    _findSwitchVisualTarget(toggle) {
      if (!toggle) return null;
      let switchFallback = null;
      let current = toggle;
      while (current) {
        const tag = current?.tagName?.toLowerCase?.();
        if (tag === "ha-control-switch") {
          return current;
        }
        if (current.classList?.contains("mdc-switch")) {
          return current;
        }
        if (!switchFallback && current.classList?.contains("switch")) {
          switchFallback = current;
        }
        current = current.parentNode || current.host || null;
      }

      const selector = "ha-control-switch, .mdc-switch, .switch";
      if (toggle.shadowRoot?.querySelector) {
        const inShadow = toggle.shadowRoot.querySelector(selector);
        if (inShadow) return inShadow;
      }

      if (typeof toggle.querySelector === "function") {
        const child = toggle.querySelector(selector);
        if (child) return child;
      }

      return switchFallback;
    }

    _queryDeep(selector) {
      const stack = [this._root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.querySelector) {
          const found = node.querySelector(selector);
          if (found) return found;
        }
        const children = node.children || [];
        for (let i = 0; i < children.length; i += 1) {
          stack.push(children[i]);
          if (children[i].shadowRoot) {
            stack.push(children[i].shadowRoot);
          }
        }
        if (node.shadowRoot) {
          stack.push(node.shadowRoot);
        }
      }
      return null;
    }

    _queryDeepAll(selector) {
      return this._queryDeepAllFrom(this._root, selector);
    }

    _queryDeepAllFrom(root, selector) {
      const results = [];
      const visit = (node) => {
        if (!node) return;
        if (node.querySelectorAll) {
          const found = node.querySelectorAll(selector);
          for (let i = 0; i < found.length; i += 1) {
            results.push(found[i]);
          }
        }

        const children = node.children || [];
        for (let i = 0; i < children.length; i += 1) {
          visit(children[i]);
          if (children[i].shadowRoot) {
            visit(children[i].shadowRoot);
          }
        }
        if (node.shadowRoot) {
          visit(node.shadowRoot);
        }
      };

      visit(root);
      return results;
    }

  }

  class ThermostatBoostCountdownCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._config = null;
      this._hass = null;
      this._timer = null;

      const style = document.createElement("style");
      style.textContent = `
        :host {
          display: block;
          height: 100%;
        }
        ha-card {
          padding: 0 8px;
          height: 100%;
          display: flex;
          align-items: center;
        }
        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 0 12px;
          width: 100%;
          min-height: var(--tile-height, 56px);
        }
        .label {
          display: flex;
          align-items: center;
          gap: 8px;
          font-weight: 500;
        }
        .value {
          color: var(--secondary-text-color);
          font-variant-numeric: tabular-nums;
        }
      `;

      this._card = document.createElement("ha-card");
      this._row = document.createElement("div");
      this._row.classList.add("row");

      this._label = document.createElement("div");
      this._label.classList.add("label");

      this._icon = document.createElement("ha-icon");
      this._name = document.createElement("span");

      this._label.append(this._icon, this._name);

      this._value = document.createElement("div");
      this._value.classList.add("value");

      this._row.append(this._label, this._value);
      this._card.append(this._row);
      this.shadowRoot.append(style, this._card);
    }

    setConfig(config) {
      this._config = { ...(config || {}) };
      this._icon.icon = this._config.icon || "mdi:timer";
      this._name.textContent = this._config.name || "Boost Time";
      this._update();
    }

    set hass(hass) {
      this._hass = hass;
      this._update();
    }

    connectedCallback() {
      this._update();
      if (!this._timer) {
        this._timer = setInterval(() => this._update(), 1000);
      }
    }

    disconnectedCallback() {
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }
    }

    _update() {
      if (!this._config?.entity) {
        this._value.textContent = "Inactive";
        return;
      }
      const hass =
        this._hass || document.querySelector("home-assistant")?.hass || null;
      if (!hass) {
        this._value.textContent = "Inactive";
        return;
      }
      this._hass = hass;
      const stateObj = hass.states[this._config.entity];
      let finishIso = stateObj?.state;
      if (!finishIso || finishIso === "unknown" || finishIso === "unavailable") {
        finishIso = stateObj?.attributes?.end_time || null;
      }
      const finish = finishIso ? parseTimestamp(finishIso) : NaN;
      if (Number.isNaN(finish)) {
        this._value.textContent = "Inactive";
        return;
      }
      this._value.textContent = formatRemaining((finish - Date.now()) / 1000);
    }
  }

  class ThermostatBoostAllCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._hass = null;
      this._config = null;
      this._helpers = null;
      this._stackConfig = null;
      this._stackCard = null;
      this._devices = [];
      this._loading = false;
      this._needsDeviceRefresh = true;
      this._error = "";
      this._offsetEntityId = null;
      this._durationEntityId = null;
      this._startButtonRefreshTimer = null;
      this._startButtonRefreshTimers = [];
      this._selectedDeviceIds = [];
      this._selectionListenerBound = false;

      const style = document.createElement("style");
      style.textContent = `
        .stack {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .message {
          padding: 12px;
          color: var(--secondary-text-color);
        }
      `;

      this._root = document.createElement("div");
      this._root.classList.add("stack");
      this._message = document.createElement("div");
      this._message.classList.add("message");
      this._root.append(this._message);
      this.shadowRoot.append(style, this._root);
    }

    static getStubConfig() {
      return {
        type: `custom:${ALL_CARD_TYPE}`,
      };
    }

    static getConfigElement() {
      return document.createElement("thermostat-boost-card-editor");
    }

    getCardSize() {
      return 4;
    }

    setConfig(config) {
      this._config = { ...(config || {}) };
      delete this._config.card_mode;
      delete this._config.multi_order;
      this._config.selection_scope_id = normalizePickerScopeId(
        this._config.selection_scope_id
      );
      this._needsDeviceRefresh = true;
      this._renderMessage("Loading Thermostat Boost devices...");
      this._ensureResolved();
    }

    set hass(hass) {
      this._hass = hass;
      this._checkDeviceListStale(hass);
      if (this._stackCard) this._stackCard.hass = this._createProxyHass();
      this._queueStartButtonStateRefresh();
      this._ensureResolved();
    }

    // Safety net: a thermostat removed from (or added to) the integration
    // changes its entities in hass.states immediately, well before any
    // config change would normally trigger _ensureResolved() to refetch the
    // device/entity registries. Spot that here (cheaply, from existing
    // hass.states - no extra calls) and flag a refresh so the picker and
    // Start/Cancel stay in sync without needing a full page reload.
    _checkDeviceListStale(hass) {
      // Only detects REMOVAL (a device the card already knows about has
      // lost its boost-active entity) - this can never produce a false
      // positive, since it only compares entities the card has already
      // resolved. An earlier version also tried to detect ADDITIONS by
      // counting every entity in hass.states whose id ends in
      // BOOST_ACTIVE_SUFFIX and comparing that count to this._devices.length.
      // That count is unreliable: it includes ANY matching entity id
      // system-wide, including an entity from a completely different
      // integration that happens to end in the same suffix (e.g.
      // sensor.indra_smart_pro_boost_active). When that happens the counts
      // permanently disagree by a fixed amount that can never resolve
      // itself, so _needsDeviceRefresh was being set back to true on every
      // single hass update forever - causing the full stack (and every
      // tile in it) to be torn down and rebuilt repeatedly, which is what
      // caused the Start/Cancel button flicker. New thermostats are still
      // picked up via the normal _ensureResolved() path when the card's
      // config changes or is reloaded.
      if (!hass?.states || this._needsDeviceRefresh) return;
      const removed = this._devices.some(
        (device) => !(device.boostActiveEntityId in hass.states)
      );
      if (removed) {
        this._needsDeviceRefresh = true;
      }
    }

    disconnectedCallback() {
      if (this._startButtonRefreshTimer) {
        clearTimeout(this._startButtonRefreshTimer);
        this._startButtonRefreshTimer = null;
      }
      this._clearStartButtonRefreshTimers();
    }

    _renderMessage(text) {
      this._message.textContent = text;
      if (!this._root.contains(this._message)) {
        this._root.innerHTML = "";
        this._root.append(this._message);
      }
    }

    async _getCardHelpers() {
      if (this._helpers) return this._helpers;
      if (!window.loadCardHelpers) return null;
      this._helpers = await window.loadCardHelpers();
      return this._helpers;
    }

    _toStateString(value) {
      const num = Number(value);
      if (!Number.isFinite(num)) return "0";
      return Number.isInteger(num) ? String(num) : String(num);
    }

    _temperatureDeltaConfig() {
      const rawUnit = this._hass?.config?.unit_system?.temperature || "";
      const normalized = String(rawUnit).toUpperCase();
      const isFahrenheit = normalized.includes("F");
      return {
        unit: isFahrenheit ? "\u00B0F" : "\u00B0C",
        min: isFahrenheit ? -10 : -5,
        max: isFahrenheit ? 10 : 5,
      };
    }

    async _ensureResolved() {
      if (!this._hass || this._loading) return;
      if (!this._needsDeviceRefresh && this._devices.length > 0 && this._stackCard) {
        return;
      }
      this._loading = true;
      try {
        const [devices, entities] = await Promise.all([
          this._hass.callWS({ type: "config/device_registry/list" }),
          this._hass.callWS({ type: "config/entity_registry/list" }),
        ]);
        this._devices = devices
          .filter((device) => {
            const domainIdentifiers = (device.identifiers || []).filter(
              (identifier) => identifier[0] === DOMAIN
            );
            if (domainIdentifiers.length === 0) return false;
            return !domainIdentifiers.some(
              (identifier) => identifier[1] === CALL_FOR_HEAT_AGGREGATE_ID
            );
          })
          .map((device) => {
            const deviceId = device.id;
            const thermostatEntityId = findThermostatEntityId(device);
            return {
              deviceId,
              label: computeLabel(device),
              thermostatEntityId,
              boostActiveEntityId: findEntityId(
                entities,
                deviceId,
                BOOST_ACTIVE_SUFFIX,
                "binary_sensor"
              ),
              boostFinishEntityId: findEntityId(
                entities,
                deviceId,
                BOOST_FINISH_SUFFIX
              ),
            };
          })
          .filter(
            (device) =>
              Boolean(device.deviceId) &&
              Boolean(device.thermostatEntityId) &&
              Boolean(device.boostActiveEntityId) &&
              Boolean(device.boostFinishEntityId)
          )
          .sort((a, b) =>
            String(a.label || "").localeCompare(String(b.label || ""), undefined, {
              sensitivity: "base",
              numeric: true,
            })
          );
        const scopeId = normalizePickerScopeId(this._config?.selection_scope_id);
        this._knownDeviceIds = await ensureKnownDeviceIds(
          this._hass,
          scopeId,
          this._devices.map((device) => device.deviceId).filter(Boolean)
        );
        // Shared offset/duration inputs live on the Call for Heat device.
        const aggregateDevice = devices.find((device) =>
          (device.identifiers || []).some(
            (identifier) =>
              identifier[0] === DOMAIN &&
              identifier[1] === CALL_FOR_HEAT_AGGREGATE_ID
          )
        );
        const aggregateEntities = aggregateDevice
          ? entities.filter((entry) => entry.device_id === aggregateDevice.id)
          : [];
        this._offsetEntityId =
          aggregateEntities.find((entry) => entry.entity_id.startsWith("number."))
            ?.entity_id || null;
        this._durationEntityId =
          aggregateEntities.find((entry) => entry.entity_id.startsWith("select."))
            ?.entity_id || null;
        this._error = "";
        this._needsDeviceRefresh = false;
      } catch (_err) {
        this._error = "Unable to resolve Thermostat Boost devices.";
        this._needsDeviceRefresh = true;
      } finally {
        this._loading = false;
        this._renderStack();
      }
    }

    _getActiveDevices() {
      if (!this._hass) return [];
      // Deliberately NOT scoped to _getConfiguredVisibleDevices(): this
      // drives Cancel-all, its countdown, and whether Cancel is enabled, all
      // of which must see every real Thermostat Boost device - including
      // one hidden from this particular card's display (e.g. a device not
      // yet enabled in this card's picker). "Cancel boost on ALL
      // thermostats" means ALL, not just the ones this card happens to
      // show. Start, by contrast, correctly stays scoped to the
      // configured/visible+selected subset, since that's a user choice of
      // which thermostats to boost from this card.
      return this._devices.filter(
        (device) => this._hass.states[device.boostActiveEntityId]?.state === "on"
      );
    }

    _getConfiguredVisibleDevices() {
      const byId = new Map(
        this._devices
          .filter((device) => Boolean(device?.deviceId))
          .map((device) => [device.deviceId, device])
      );
      const sourceOrder = Array.isArray(this._config?.multi_order)
        ? this._config.multi_order
        : [];
      const sourceSelection = this._config?.multi_selection;
      const order = [];
      const seen = new Set();
      const visibility = {};

      const addFromSelection = (deviceId, isVisible) => {
        if (!byId.has(deviceId) || seen.has(deviceId)) return;
        seen.add(deviceId);
        order.push(deviceId);
        visibility[deviceId] = Boolean(isVisible);
      };

      for (const deviceId of sourceOrder) {
        if (!byId.has(deviceId) || seen.has(deviceId)) continue;
        seen.add(deviceId);
        order.push(deviceId);
      }
      if (Array.isArray(sourceSelection)) {
        for (const item of sourceSelection) {
          if (typeof item === "string") {
            addFromSelection(item, true);
            continue;
          }
          const deviceId =
            item && typeof item === "object" ? item.device_id : null;
          if (!deviceId) continue;
          const visible =
            item.visible === undefined ? true : Boolean(item.visible);
          addFromSelection(deviceId, visible);
        }
      } else if (
        sourceSelection &&
        typeof sourceSelection === "object" &&
        !Array.isArray(sourceSelection)
      ) {
        for (const [deviceId, rawVisible] of Object.entries(sourceSelection)) {
          addFromSelection(deviceId, rawVisible);
        }
      }
      // Devices with no explicit config entry default to visible only if
      // the backend recorded them as "known" (already existing before this
      // card's known-device baseline was captured). A device that is
      // genuinely new - unknown to the baseline and absent from config -
      // defaults to hidden until the user enables it in the card editor.
      for (const device of this._devices) {
        const deviceId = device?.deviceId;
        if (!deviceId || seen.has(deviceId)) continue;
        seen.add(deviceId);
        order.push(deviceId);
        visibility[deviceId] = this._knownDeviceIds
          ? this._knownDeviceIds.has(deviceId)
          : true;
      }
      return order
        .map((deviceId) => byId.get(deviceId))
        .filter((device) => {
          if (!device) return false;
          if (visibility[device.deviceId] === undefined) return true;
          return Boolean(visibility[device.deviceId]);
        });
    }

    _getCountdownText() {
      if (!this._hass) return null;
      const activeDevices = this._getActiveDevices();
      if (activeDevices.length === 0) return null;

      const endTimestamps = activeDevices
        .map((device) => {
          const finishState = this._hass.states[device.boostFinishEntityId];
          const raw =
            finishState?.state || finishState?.attributes?.end_time || null;
          return parseTimestamp(raw);
        })
        .filter((value) => !Number.isNaN(value));
      if (endTimestamps.length === 0) return null;
      const maxEnd = Math.max(...endTimestamps);
      return new Date(maxEnd).toISOString();
    }


    _durationFromOption(option) {
      const totalMinutes = durationOptionMinutes(option);
      return {
        days: Math.floor(totalMinutes / 1440),
        hours: Math.floor((totalMinutes % 1440) / 60),
        minutes: totalMinutes % 60,
      };
    }

    _getOffsetValue() {
      const raw = Number(this._hass?.states?.[this._offsetEntityId]?.state);
      return Number.isFinite(raw) ? raw : 0;
    }

    _getDurationOption() {
      const state = this._hass?.states?.[this._durationEntityId]?.state;
      return DURATION_OPTION_LABELS.includes(state) ? state : DURATION_OPTION_NONE;
    }

    async _resetMultiInputs() {
      if (!this._hass) return;
      try {
        if (this._offsetEntityId) {
          await this._hass.callService("number", "set_value", {
            entity_id: this._offsetEntityId,
            value: 0,
          });
        }
        if (this._durationEntityId) {
          await this._hass.callService("select", "select_option", {
            entity_id: this._durationEntityId,
            option: DURATION_OPTION_NONE,
          });
        }
      } catch (_err) {
        // Non-fatal: the boost has already started.
      }
    }

    async _handleStart() {
      if (!this._hass) return;
      this._syncSelectedDeviceIdsFromPicker();
      // Safety net: never send a device_id that no longer resolves to a
      // configured, visible Thermostat Boost device (e.g. removed from the
      // integration after this card last refreshed). One stale id must not
      // block the boost for every other selected thermostat.
      const validDeviceIds = new Set(
        this._getConfiguredVisibleDevices().map((device) => device.deviceId)
      );
      this._selectedDeviceIds = (this._selectedDeviceIds || []).filter((id) =>
        validDeviceIds.has(id)
      );
      const option = this._getDurationOption();
      const tempDelta = this._getOffsetValue();
      const duration = this._durationFromOption(option);
      const totalMinutes = durationOptionMinutes(option);
      if (totalMinutes <= 0 || tempDelta === 0) return;

      const visibleDevices = this._getConfiguredVisibleDevices();
      if (visibleDevices.length === 0) {
        this._error = "No thermostats are visible in this card configuration.";
        this._renderStack();
        return;
      }

      if (!this._selectedDeviceIds || this._selectedDeviceIds.length === 0) {
        this._error = "No thermostats selected for boost.";
        this._renderStack();
        return;
      }

      this._error = "";
      try {
        await this._hass.callService(DOMAIN, "start_boost", {
          device_id: this._selectedDeviceIds,
          time: duration,
          temperature_delta: tempDelta,
        });
        // Reset the shared offset and duration after a successful start.
        await this._resetMultiInputs();
        if (this._stackCard) {
          this._stackCard.hass = this._createProxyHass();
          this._queueStartButtonStateRefresh();
        } else {
          await this._renderStack();
        }
      } catch (_err) {
        this._error = "Failed to start boost for selected thermostats.";
        this._renderStack();
      }
    }

    async _handleCancel() {
      if (!this._hass) return;
      const activeDeviceIds = this._getActiveDevices().map(
        (device) => device.deviceId
      );
      if (activeDeviceIds.length === 0) return;

      this._error = "";
      try {
        await this._hass.callService(DOMAIN, "finish_boost", {
          device_id: activeDeviceIds,
        });
      } catch (_err) {
        this._error = "Failed to cancel active boosts.";
        this._renderStack();
      }
    }

    _virtualStates() {
      const finishIso = this._getCountdownText();
      return {
        "sensor.thermostat_boost_all_finish": {
          entity_id: "sensor.thermostat_boost_all_finish",
          state: finishIso || "Inactive",
          attributes: {
            friendly_name: "All Thermostats Boost Finish",
            end_time: finishIso || null,
          },
        },
      };
    }

    _createProxyHass() {
      if (!this._hass) return null;
      const states = {
        ...this._hass.states,
        ...this._virtualStates(),
      };
      return {
        ...this._hass,
        states,
        callService: async (domain, service, serviceData, target) => {
          if (
            domain === DOMAIN &&
            service === "start_boost" &&
            serviceData?.device_id === "__all_thermostat_boost_devices__"
          ) {
            await this._handleStart();
            return;
          }
          if (
            domain === DOMAIN &&
            service === "finish_boost" &&
            serviceData?.device_id === "__all_thermostat_boost_devices__"
          ) {
            await this._handleCancel();
            return;
          }
          return this._hass.callService(domain, service, serviceData, target);
        },
      };
    }

    _buildStackConfig() {
      const disabled =
        durationOptionMinutes(this._getDurationOption()) <= 0 ||
        this._getOffsetValue() === 0 ||
        !this._selectedDeviceIds ||
        this._selectedDeviceIds.length === 0;
      const startAction = disabled
        ? { action: "none" }
        : {
            action: "call-service",
            service: `${DOMAIN}.start_boost`,
            service_data: {
              device_id: "__all_thermostat_boost_devices__",
            },
          };
      const devicePickerCard = {
        type: "custom:thermostat-boost-device-picker",
        selection_scope_id: normalizePickerScopeId(
          this._config?.selection_scope_id
        ),
        devices: this._getConfiguredVisibleDevices().map((device) => {
          const icon =
            this._hass?.states?.[device.thermostatEntityId]?.attributes?.icon ||
            "mdi:thermostat";
          return {
            device_id: device.deviceId,
            label: device.label,
            icon,
          };
        }),
      };
      const cards = [
        devicePickerCard,
        this._offsetEntityId && this._durationEntityId
          ? {
              // Offset | Duration side by side. This card renders inside its
              // own vertical-stack, where grid_options has no effect, so a
              // 2-column grid is used for this one row. Both are real entities
              // on the Call for Heat device, shared by all multi cards.
              type: "grid",
              columns: 2,
              square: false,
              cards: [
                {
                  type: "tile",
                  entity: this._offsetEntityId,
                  name: "Offset",
                  vertical: false,
                  tap_action: { action: "none" },
                  features: [{ type: "numeric-input", style: "slider" }],
                  features_position: "bottom",
                },
                {
                  type: "tile",
                  entity: this._durationEntityId,
                  name: "Duration",
                  hide_state: true,
                  vertical: false,
                  tap_action: { action: "none" },
                  features: [{ type: "select-options" }],
                  features_position: "bottom",
                },
              ],
            }
          : {
              type: "markdown",
              content:
                "Offset/duration entities not found on the *Thermostat Boost Call for Heat* device. Restart Home Assistant after updating the integration.",
            },
        {
          type: "tile",
          color: "green",
          name: "Start boost on selected thermostats",
          hide_state: true,
          vertical: false,
          icon: "mdi:rocket-launch",
          entity: "sensor.thermostat_boost_all_finish",
          tap_action: startAction,
          icon_tap_action: startAction,
          hold_action: {
            action: "none",
          },
          double_tap_action: {
            action: "none",
          },
        },
      ];

      if (this._error) {
        cards.push({
          type: "markdown",
          content: `**Error:** ${this._error}`,
        });
      }
      return {
        type: "vertical-stack",
        cards,
      };
    }

    async _renderStack() {
      if (!this._hass) {
        this._renderMessage("Waiting for Home Assistant...");
        return;
      }
      if (this._loading) {
        this._renderMessage("Loading Thermostat Boost devices...");
        return;
      }
      if (this._error && this._devices.length === 0) {
        this._renderMessage(this._error);
        return;
      }
      if (this._devices.length === 0) {
        this._renderMessage("No Thermostat Boost devices found.");
        return;
      }

      this._stackConfig = this._buildStackConfig();
      const helpers = await this._getCardHelpers();
      if (!helpers) {
        this._renderMessage("Unable to load card helpers.");
        return;
      }

      const nextCard = await helpers.createCardElement(this._stackConfig);
      const proxiedHass = this._createProxyHass();
      if (proxiedHass) nextCard.hass = proxiedHass;

      this._root.innerHTML = "";
      this._root.append(nextCard);
      this._stackCard = nextCard;
      this._bindPickerEvents();
      this._queueStartButtonStateRefresh();
    }

    _queueStartButtonStateRefresh() {
      // Debounce: cancel any pending timer and restart it. The apply only
      // fires after a 50ms quiet period with no new hass updates. With
      // many thermostats, HA sends bursts of state updates in quick
      // succession; debouncing means one apply fires at the end of the
      // burst instead of one per entity update, eliminating the flicker
      // on the Start and Cancel buttons. The _clearStartButtonRefreshTimers
      // list is kept for compatibility but stays empty with this approach.
      this._clearStartButtonRefreshTimers();
      if (this._startButtonRefreshTimer) {
        clearTimeout(this._startButtonRefreshTimer);
      }
      this._startButtonRefreshTimer = setTimeout(() => {
        this._startButtonRefreshTimer = null;
        this._applyStartButtonDisabledState();
      }, 50);
    }


    _setTileDisabledVisual(tile, disabled, tooltip) {
      // Skip all DOM mutations if neither the disabled state nor the tile
      // reference has changed since the last call. Without this guard,
      // every hass update from every thermostat (even ones that don't
      // affect button state) triggers opacity/cursor writes on the tile,
      // causing visible flicker. We use a WeakMap keyed on the tile element
      // so each tile tracks its own last state independently.
      if (!ThermostatBoostAllCard._tileDisabledCache) {
        ThermostatBoostAllCard._tileDisabledCache = new WeakMap();
      }
      const cache = ThermostatBoostAllCard._tileDisabledCache;
      if (cache.get(tile) === disabled) return;
      cache.set(tile, disabled);

      const tileVisual = this._findTileVisualTarget(tile);
      const card = tile.shadowRoot?.querySelector?.("ha-card");
      const targets = [tile, tileVisual, card].filter(Boolean);
      for (const target of targets) {
        if (!target?.style) continue;
        target.style.opacity = disabled ? DISABLED_BUTTON_OPACITY : "";
        target.style.cursor = disabled ? "not-allowed" : "";
      }
      for (const target of targets) {
        if (!target?.setAttribute || !target?.removeAttribute) continue;
        if (disabled) {
          target.setAttribute("title", tooltip);
        } else {
          target.removeAttribute("title");
        }
      }
    }

    _applyStartButtonDisabledState() {
      const disabled =
        durationOptionMinutes(this._getDurationOption()) <= 0 ||
        this._getOffsetValue() === 0 ||
        !this._selectedDeviceIds ||
        this._selectedDeviceIds.length === 0;
      const cancelDisabled = this._getActiveDevices().length === 0;
      const startAction = disabled
        ? { action: "none" }
        : {
            action: "call-service",
            service: `${DOMAIN}.start_boost`,
            service_data: {
              device_id: "__all_thermostat_boost_devices__",
            },
          };
      const cancelAction = cancelDisabled
        ? { action: "none" }
        : {
            action: "call-service",
            service: `${DOMAIN}.finish_boost`,
            service_data: {
              device_id: "__all_thermostat_boost_devices__",
            },
          };
      const tiles = this._queryDeepAllFrom(this._root, "hui-tile-card");
      for (const tile of tiles) {
        const tileName = tile?._config?.name || tile?.config?.name || "";
        if (tileName === "Start boost on selected thermostats") {
          this._setTileAction(tile, startAction);
          this._setTileDisabledVisual(tile, disabled, ALL_BOOST_DISABLED_TOOLTIP);
          continue;
        }
        if (tileName === "Cancel boost on ALL thermostats") {
          this._setTileAction(tile, cancelAction);
          this._setTileDisabledVisual(
            tile,
            cancelDisabled,
            ALL_BOOST_CANCEL_DISABLED_TOOLTIP
          );
        }
      }
    }
    _setTileAction(tile, startAction) {
      const current = tile?._config || tile?.config;
      if (!current) return;
      const currentAction = current.tap_action?.action;
      if (currentAction === startAction.action) return;
      const nextConfig = {
        ...current,
        tap_action: startAction,
        icon_tap_action: startAction,
      };
      if (typeof tile.setConfig === "function") {
        tile.setConfig(nextConfig);
        return;
      }
      tile._config = nextConfig;
      tile.config = nextConfig;
      if (typeof tile.requestUpdate === "function") {
        tile.requestUpdate();
      }
    }

    _clearStartButtonRefreshTimers() {
      for (const timer of this._startButtonRefreshTimers) {
        clearTimeout(timer);
      }
      this._startButtonRefreshTimers = [];
    }

    _findTileVisualTarget(tile) {
      if (!tile?.shadowRoot?.querySelector) return tile;
      return (
        tile.shadowRoot.querySelector("ha-card") ||
        tile.shadowRoot.querySelector(".container") ||
        tile.shadowRoot.querySelector("#container") ||
        tile.shadowRoot.querySelector(".content") ||
        tile
      );
    }

    _queryDeepAllFrom(root, selector) {
      const results = [];
      const visit = (node) => {
        if (!node) return;
        if (node.querySelectorAll) {
          const found = node.querySelectorAll(selector);
          for (let i = 0; i < found.length; i += 1) {
            results.push(found[i]);
          }
        }

        const children = node.children || [];
        for (let i = 0; i < children.length; i += 1) {
          visit(children[i]);
          if (children[i].shadowRoot) {
            visit(children[i].shadowRoot);
          }
        }
        if (node.shadowRoot) {
          visit(node.shadowRoot);
        }
      };

      visit(root);
      return results;
    }

    _bindPickerEvents() {
      if (!this._root || this._selectionListenerBound) return;
      this._selectionListenerBound = true;
      this._root.addEventListener("thermostat-boost-selection-changed", (event) => {
        const selection = event?.detail?.selection;
        if (!selection || typeof selection !== "object") return;
        const allowed = new Set(
          this._getConfiguredVisibleDevices()
            .map((device) => device.deviceId)
            .filter(Boolean)
        );
        this._selectedDeviceIds = Object.keys(selection).filter(
          (deviceId) => selection[deviceId] && allowed.has(deviceId)
        );
        this._queueStartButtonStateRefresh();
      });
      const picker = this._queryDeepAllFrom(
        this._root,
        "thermostat-boost-device-picker"
      )[0];
      if (picker && typeof picker.getSelection === "function") {
        this._syncSelectedDeviceIdsFromPicker();
        this._queueStartButtonStateRefresh();
      }
    }

    _syncSelectedDeviceIdsFromPicker() {
      if (!this._root) return;
      const picker = this._queryDeepAllFrom(
        this._root,
        "thermostat-boost-device-picker"
      )[0];
      if (!picker || typeof picker.getSelection !== "function") return;
      const selection = picker.getSelection();
      if (!selection || typeof selection !== "object") return;
      const allowed = new Set(
        this._getConfiguredVisibleDevices()
          .map((device) => device.deviceId)
          .filter(Boolean)
      );
      this._selectedDeviceIds = Object.keys(selection).filter(
        (deviceId) => selection[deviceId] && allowed.has(deviceId)
      );
    }
  }

  class ThermostatBoostCancelAllCard extends ThermostatBoostAllCard {
    static getStubConfig() {
      return {
        type: `custom:${CANCEL_ALL_CARD_TYPE}`,
      };
    }

    static getConfigElement() {
      return document.createElement("thermostat-boost-card-editor");
    }

    getCardSize() {
      return 1;
    }

    _buildStackConfig() {
      const cancelDisabled = this._getActiveDevices().length === 0;
      const cancelAction = cancelDisabled
        ? { action: "none" }
        : {
            action: "call-service",
            service: `${DOMAIN}.finish_boost`,
            service_data: {
              device_id: "__all_thermostat_boost_devices__",
            },
          };
      const cards = [
        {
          type: "tile",
          entity: "sensor.thermostat_boost_all_finish",
          tap_action: cancelAction,
          icon_tap_action: cancelAction,
          color: "red",
          name: "Cancel boost on ALL thermostats",
          hide_state: true,
          icon: "mdi:rocket",
        },
      ];

      if (this._error) {
        cards.push({
          type: "markdown",
          content: `**Error:** ${this._error}`,
        });
      }

      return {
        type: "vertical-stack",
        cards,
      };
    }
  }

  class ThermostatBoostDevicePickerCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._devices = [];
      this._selection = {};
      this._selectionLoaded = false;
      this._selectionLoadPromise = null;
      this._selectionSource = "none";
      this._selectionScopeId = DEFAULT_PICKER_SCOPE_ID;
    }

    setConfig(config) {
      this._config = config || {};
      const nextScopeId = normalizePickerScopeId(this._config.selection_scope_id);
      const scopeChanged = nextScopeId !== this._selectionScopeId;
      this._selectionScopeId = nextScopeId;
      if (scopeChanged) {
        this._selection = {};
        this._selectionLoaded = false;
        this._selectionLoadPromise = null;
        this._selectionSource = "none";
      }
      this._devices = Array.isArray(this._config.devices)
        ? this._config.devices
        : [];
      for (const device of this._devices) {
        const deviceId = device?.device_id;
        if (!deviceId) continue;
        if (this._selection[deviceId] === undefined) {
          this._selection[deviceId] = true;
        }
      }
      this._ensureSelectionLoaded();
      this._render();
    }

    set hass(hass) {
      this._hass = hass;
      this._ensureSelectionLoaded();
      if (this._selectionLoaded && this._selectionSource === "local_storage") {
        this._refreshSelectionFromHaStorage();
      }
      this._render();
    }

    getCardSize() {
      return Math.max(1, this._devices.length);
    }

    getSelection() {
      return { ...this._selection };
    }

    _getStorageHass() {
      const realHass = document.querySelector("home-assistant")?.hass || null;
      if (realHass?.callWS) return realHass;
      if (this._hass?.callWS) return this._hass;
      return realHass || this._hass || null;
    }

    _getLocalStorageKey() {
      return `${DEVICE_PICKER_STORAGE_KEY}.${this._selectionScopeId}`;
    }

    async _ensureSelectionLoaded() {
      if (this._selectionLoaded || this._selectionLoadPromise) return;
      this._selectionLoadPromise = (async () => {
        const hass = this._getStorageHass();
        let stored = null;
        let source = "none";
        if (hass?.callWS) {
          try {
            const result = await hass.callWS({
              type: PICKER_WS_GET,
              // user_id is derived server-side from the authenticated
              // connection, never trusted from the client.
              scope_id: this._selectionScopeId,
            });
            stored = result?.selection ?? null;
            if (stored) {
              source = "ha_ws";
            }
          } catch (_err) {
            stored = null;
          }
        }
        if (!stored) {
          try {
            let raw = window?.localStorage?.getItem?.(this._getLocalStorageKey());
            if (!raw && this._selectionScopeId === DEFAULT_PICKER_SCOPE_ID) {
              raw = window?.localStorage?.getItem?.(DEVICE_PICKER_STORAGE_KEY);
            }
            stored = raw ? JSON.parse(raw) : null;
            if (stored) {
              source = "local_storage";
            }
          } catch (_err) {
            stored = null;
          }
        }
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          for (const device of this._devices) {
            const deviceId = device?.device_id;
            if (!deviceId) continue;
            if (Object.prototype.hasOwnProperty.call(stored, deviceId)) {
              this._selection[deviceId] = Boolean(stored[deviceId]);
            }
          }
        }
        if (source === "local_storage" && hass?.callWS) {
          const refreshedSource = await this._refreshSelectionFromHaStorage();
          if (refreshedSource) {
            source = refreshedSource;
          }
        }
        this._selectionLoaded = true;
        this._selectionLoadPromise = null;
        this._selectionSource = source;
        this._emitSelectionChanged();
        this._render();
      })();
    }

    async _persistSelection() {
      try {
        window?.localStorage?.setItem?.(
          this._getLocalStorageKey(),
          JSON.stringify(this._selection)
        );
        if (this._selectionScopeId === DEFAULT_PICKER_SCOPE_ID) {
          window?.localStorage?.setItem?.(
            DEVICE_PICKER_STORAGE_KEY,
            JSON.stringify(this._selection)
          );
        }
      } catch (_err) {
        // Ignore local storage failures
      }
      const hass = this._getStorageHass();
      if (!hass?.callWS) return;
      try {
        await hass.callWS({
          type: PICKER_WS_SET,
          // user_id is derived server-side from the authenticated
          // connection, never trusted from the client.
          scope_id: this._selectionScopeId,
          selection: this._selection,
        });
        return;
      } catch (err) {
        void err;
      }
    }

    async _refreshSelectionFromHaStorage() {
      const hass = this._getStorageHass();
      if (!hass?.callWS) return null;
      let stored = null;
      try {
        const result = await hass.callWS({
          type: PICKER_WS_GET,
          // user_id is derived server-side from the authenticated
          // connection, never trusted from the client.
          scope_id: this._selectionScopeId,
        });
        stored = result?.selection ?? null;
      } catch (_err) {
        stored = null;
      }
      if (stored && typeof stored === "object" && !Array.isArray(stored)) {
        for (const device of this._devices) {
          const deviceId = device?.device_id;
          if (!deviceId) continue;
          if (Object.prototype.hasOwnProperty.call(stored, deviceId)) {
            this._selection[deviceId] = Boolean(stored[deviceId]);
          }
        }
        this._selectionSource = "ha_ws";
        this._emitSelectionChanged();
        this._render();
        return "ha_ws";
      }
      await this._persistSelection();
      this._selectionSource = "ha_ws_promoted";
      return "ha_ws_promoted";
    }

    _render() {
      if (!this.shadowRoot) return;
      this.shadowRoot.innerHTML = "";

      const allSelected =
        this._devices.length > 0 &&
        this._devices.every((device) =>
          Boolean(this._selection[device?.device_id])
        );

      const style = document.createElement("style");
      style.textContent = `
        .card {
          padding: 8px 12px;
        }
        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 6px 2px;
        }
        .row-header {
          padding-bottom: 10px;
          border-bottom: 1px solid var(--divider-color, rgba(0, 0, 0, 0.12));
          margin-bottom: 6px;
        }
        .row-footer {
          padding-top: 10px;
          border-top: 1px solid var(--divider-color, rgba(0, 0, 0, 0.12));
          margin-top: 6px;
        }
        .label {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          color: var(--primary-text-color);
          font-size: 14px;
        }
        .label span {
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        ha-icon {
          color: var(--secondary-text-color);
        }
      `;

      const card = document.createElement("ha-card");
      card.classList.add("card");

      const content = document.createElement("div");

      const headerRow = document.createElement("div");
      headerRow.classList.add("row", "row-header");

      const headerLabel = document.createElement("div");
      headerLabel.classList.add("label");

      const headerIcon = document.createElement("ha-icon");
      headerIcon.setAttribute("icon", "mdi:select-all");

      const headerText = document.createElement("span");
      headerText.textContent = "Select all";

      headerLabel.append(headerIcon, headerText);

      const headerToggle = document.createElement("ha-switch");
      headerToggle.checked = allSelected;
      headerToggle.addEventListener("change", (event) => {
        const checked = Boolean(event?.target?.checked);
        for (const device of this._devices) {
          const deviceId = device?.device_id;
          if (!deviceId) continue;
          this._selection[deviceId] = checked;
        }
        this._emitSelectionChanged();
        this._persistSelection();
        this._render();
      });

      headerRow.append(headerLabel, headerToggle);
      content.append(headerRow);

      for (const device of this._devices) {
        const row = document.createElement("div");
        row.classList.add("row");

        const label = document.createElement("div");
        label.classList.add("label");

        const icon = document.createElement("ha-icon");
        icon.setAttribute("icon", device?.icon || "mdi:thermostat");

        const name = document.createElement("span");
        name.textContent = device?.label || "Thermostat";

        label.append(icon, name);

        const toggle = document.createElement("ha-switch");
        const deviceId = device?.device_id || "";
        toggle.checked = Boolean(this._selection[deviceId]);
        toggle.addEventListener("change", (event) => {
          this._selection[deviceId] = Boolean(event?.target?.checked);
          this._emitSelectionChanged();
          this._persistSelection();
          this._render();
        });

        row.append(label, toggle);
        content.append(row);
      }

      const footerRow = document.createElement("div");
      footerRow.classList.add("row", "row-footer");

      const footerLabel = document.createElement("div");
      footerLabel.classList.add("label");

      const footerIcon = document.createElement("ha-icon");
      footerIcon.setAttribute("icon", "mdi:swap-vertical");

      const footerText = document.createElement("span");
      footerText.textContent = "Invert selection";

      footerLabel.append(footerIcon, footerText);

      const footerToggle = document.createElement("ha-switch");
      footerToggle.checked = false;
      footerToggle.addEventListener("change", () => {
        for (const device of this._devices) {
          const deviceId = device?.device_id;
          if (!deviceId) continue;
          this._selection[deviceId] = !this._selection[deviceId];
        }
        this._emitSelectionChanged();
        this._persistSelection();
        this._render();
      });

      footerRow.append(footerLabel, footerToggle);
      content.append(footerRow);

      card.append(content);
      this.shadowRoot.append(style, card);
    }

    _emitSelectionChanged() {
      this.dispatchEvent(
        new CustomEvent("thermostat-boost-selection-changed", {
          detail: { selection: { ...this._selection } },
          bubbles: true,
          composed: true,
        })
      );
    }
  }

  class ThermostatBoostCardEditor extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._config = null;
      this._hass = null;
      this._schedulerWarningToken = 0;
      this._multiSettings = null;
      this._multiDevices = [];
      this._multiRenderToken = 0;
      this._multiDevicesPromise = null;

      const style = document.createElement("style");
      style.textContent = `
        .editor {
          display: flex;
          flex-direction: column;
          gap: 12px;
          padding: 4px 0;
        }
        .editor-help {
          color: var(--secondary-text-color);
          font-size: 13px;
          line-height: 1.35;
        }
        .editor-warning {
          display: none;
          padding: 10px 12px;
          border-radius: 8px;
          border: 1px solid var(--warning-color, #f4b400);
          background: var(--warning-bg-color, rgba(244, 180, 0, 0.12));
          color: var(--primary-text-color);
          font-size: 13px;
          line-height: 1.35;
        }
        .editor-multi {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .multi-card {
          padding: 8px 12px;
        }
        .multi-scope {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 10px 12px;
          border-radius: 10px;
          border: 1px solid var(--warning-color, #f4b400);
          background: var(--warning-bg-color, rgba(244, 180, 0, 0.12));
        }
        .multi-scope-warning {
          color: var(--primary-text-color);
          font-size: 12px;
          font-weight: 600;
          letter-spacing: 0.01em;
        }
        .multi-scope-label {
          color: var(--primary-text-color);
          font-size: 13px;
          font-weight: 700;
        }
        .multi-scope-input {
          width: 100%;
          box-sizing: border-box;
          border: 1px solid var(--warning-color, #f4b400);
          border-radius: 8px;
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font: inherit;
          line-height: 1.3;
          padding: 8px 10px;
        }
        .multi-scope-help {
          color: var(--primary-text-color);
          font-size: 12px;
          line-height: 1.35;
        }
        .multi-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 6px 2px;
          border-radius: 8px;
        }
        .multi-row.dragging {
          opacity: 0.55;
        }
        .multi-row.drop-target {
          background: var(--secondary-background-color, rgba(0, 0, 0, 0.04));
        }
        .multi-main {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          flex: 1 1 auto;
        }
        .multi-handle {
          color: var(--secondary-text-color);
          cursor: grab;
          flex: 0 0 auto;
        }
        .multi-handle:active {
          cursor: grabbing;
        }
        .multi-label {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          color: var(--primary-text-color);
          font-size: 14px;
        }
        .multi-label span {
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .multi-label ha-icon {
          color: var(--secondary-text-color);
        }
      `;

      this._container = document.createElement("div");
      this._container.classList.add("editor");

      this._helper = document.createElement("div");
      this._helper.classList.add("editor-help");
      this._helper.textContent =
        "Choose which Thermostat Boost card to add.";

      this._warning = document.createElement("div");
      this._warning.classList.add("editor-warning");

      this._multiSettings = document.createElement("div");
      this._multiSettings.classList.add("editor-multi");

      this._form = document.createElement("ha-form");
      this._form.addEventListener("value-changed", (event) => {
        const value = event.detail?.value;
        if (value === undefined || value === null) return;
        this._valueChanged(value);
      });

      this._container.append(
        this._helper,
        this._form,
        this._warning,
        this._multiSettings
      );
      this.shadowRoot.append(style, this._container);
    }

    setConfig(config) {
      this._config = {
        type: `custom:${CARD_TYPE}`,
        ...(config || {}),
      };
      const incomingType =
        typeof config?.type === "string" ? config.type.trim() : "";
      let sanitized = false;
      if (incomingType === `custom:${ALL_CARD_TYPE}`) {
        this._config.card_mode = CARD_MODE_MULTI;
        sanitized = true;
      } else if (incomingType === `custom:${CANCEL_ALL_CARD_TYPE}`) {
        this._config.card_mode = CARD_MODE_CANCEL_ALL;
        sanitized = true;
      }
      this._config.type = `custom:${CARD_TYPE}`;
      if ("multi_order" in this._config) {
        delete this._config.multi_order;
        sanitized = true;
      }

      const currentMode = this._getCurrentMode();
      if (currentMode === CARD_MODE_MULTI) {
        const hasExplicitScope =
          typeof this._config.selection_scope_id === "string" &&
          this._config.selection_scope_id.trim() !== "";
        const normalizedScope = normalizePickerScopeId(
          hasExplicitScope
            ? this._config.selection_scope_id
            : this._generateSelectionScopeId()
        );
        if (this._config.selection_scope_id !== normalizedScope) {
          this._config.selection_scope_id = normalizedScope;
          sanitized = true;
        }
      } else if ("selection_scope_id" in this._config) {
        delete this._config.selection_scope_id;
        sanitized = true;
      }
      if (sanitized) {
        this.dispatchEvent(
          new CustomEvent("config-changed", {
            detail: { config: this._config },
            bubbles: true,
            composed: true,
          })
        );
      }
      this._renderForm();
    }

    set hass(hass) {
      const firstHass = !this._hass;
      this._hass = hass;
      if (firstHass) this._renderForm();
    }

    _renderForm() {
      if (!this._form || !this._hass) return;
      const currentMode = this._getCurrentMode();
      this._form.hass = this._hass;
      this._form.style.display = "";
      this._form.computeLabel = (schema) => {
        if (schema?.name === "card_mode") return "Card type";
        if (schema?.name === "device_id") return "Thermostat";
        if (schema?.name === "use_scheduler_component_card") {
          return "Include Scheduler card";
        }
        return schema?.label || schema?.name || "";
      };
      const schema = [
        {
          name: "card_mode",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "", label: "Choose a card mode" },
                { value: CARD_MODE_OVERVIEW, label: "Overview card" },
                {
                  value: CARD_MODE_MULTI,
                  label: "Multiple thermostats card",
                },
                { value: CARD_MODE_CANCEL_ALL, label: "Cancel all button" },
              ],
            },
          },
        },
      ];
      if (currentMode === CARD_MODE_OVERVIEW) {
        schema.push(
          {
            name: "device_id",
            selector: {
              device: {
                integration: DOMAIN,
                entity: { domain: "sensor" },
              },
            },
          },
          {
            name: "use_scheduler_component_card",
            selector: {
              boolean: {},
            },
          }
        );
      }
      this._form.schema = schema;
      this._form.data = {
        card_mode: currentMode || "",
        ...(currentMode === CARD_MODE_OVERVIEW
          ? {
              device_id: this._config?.device_id || "",
              use_scheduler_component_card:
                this._config?.use_scheduler_component_card !== false,
            }
          : {}),
      };
      this._helper.textContent = this._helperTextForMode(currentMode);
      this._updateSchedulerWarning(currentMode);
      if (currentMode === CARD_MODE_MULTI) {
        void this._renderMultiSettings();
      } else {
        this._multiSettings.innerHTML = "";
      }
    }

    _getCurrentMode() {
      const mode = this._config?.card_mode;
      if (typeof mode === "string" && mode.trim()) {
        return mode.trim();
      }
      if (this._config?.device_id || this._config?.entity_id) {
        return CARD_MODE_OVERVIEW;
      }
      return "";
    }

    _helperTextForMode(mode) {
      if (!mode) {
        return "Choose which Thermostat Boost card to add.";
      }
      if (mode === CARD_MODE_OVERVIEW) {
        return "Configure a single thermostat boost card.";
      }
      if (mode === CARD_MODE_MULTI) {
        return "This card lets you boost multiple selected thermostats at once.";
      }
      if (mode === CARD_MODE_CANCEL_ALL) {
        return "This card renders the standalone cancel-all button.";
      }
      return "Choose which Thermostat Boost card to add.";
    }

    _generateSelectionScopeId() {
      const randomPart =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
          : `${Date.now().toString(36)}${Math.random()
              .toString(36)
              .slice(2, 8)}`;
      return normalizePickerScopeId(`scope_${randomPart}`);
    }

    _buildScopeEditorRow() {
      const row = document.createElement("div");
      row.classList.add("multi-scope");

      const warning = document.createElement("div");
      warning.classList.add("multi-scope-warning");
      warning.textContent = "Potential Card ID conflict";

      const label = document.createElement("label");
      label.classList.add("multi-scope-label");
      label.textContent = "Card ID";

      const input = document.createElement("input");
      input.classList.add("multi-scope-input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.placeholder = "Enter a unique Card ID";
      input.value = normalizePickerScopeId(this._config?.selection_scope_id);
      input.addEventListener("change", (event) => {
        const rawValue = event?.target?.value;
        this._valueChanged({
          selection_scope_id: normalizePickerScopeId(rawValue),
        });
      });

      const help = document.createElement("div");
      help.classList.add("multi-scope-help");
      help.textContent =
        "It looks like another card already uses this Card ID. If this is a duplicated card (and not the original), shared saved states may cause unexpected behavior. To avoid this, give this card a different Card ID unless you intentionally want shared saved states e.g. if you want the same card in two different places on your dashboard.";

      row.append(warning, label, input, help);
      return row;
    }

    _isMultiBoostCardConfig(config) {
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        return false;
      }
      const type = typeof config.type === "string" ? config.type.trim() : "";
      if (type === `custom:${CARD_TYPE}`) {
        const mode =
          typeof config.card_mode === "string" ? config.card_mode.trim() : "";
        return mode === CARD_MODE_MULTI;
      }
      return type === `custom:${ALL_CARD_TYPE}`;
    }

    _countScopeUsageInNode(node, scopeId) {
      if (node == null) return 0;
      if (Array.isArray(node)) {
        let total = 0;
        for (const item of node) {
          total += this._countScopeUsageInNode(item, scopeId);
        }
        return total;
      }
      if (typeof node !== "object") return 0;

      let total = 0;
      if (this._isMultiBoostCardConfig(node)) {
        const nodeScope = normalizePickerScopeId(node.selection_scope_id);
        if (nodeScope === scopeId) {
          total += 1;
        }
      }
      for (const value of Object.values(node)) {
        total += this._countScopeUsageInNode(value, scopeId);
      }
      return total;
    }

    _getDashboardConfigForScopeCheck() {
      const sources = [
        this._hass?.lovelace?.config,
        this._hass?.lovelace?.rawConfig,
        document.querySelector("hui-root")?.lovelace?.config,
        document.querySelector("ha-panel-lovelace")?.lovelace?.config,
        document.querySelector("home-assistant")?.hass?.lovelace?.config,
      ];
      for (const source of sources) {
        if (source && typeof source === "object") {
          return source;
        }
      }
      return null;
    }

    async _shouldShowScopeEditor() {
      if (!this._hass) return false;
      const currentMode = this._getCurrentMode();
      if (currentMode !== CARD_MODE_MULTI) return false;
      const scopeId = normalizePickerScopeId(this._config?.selection_scope_id);
      const localConfig = this._getDashboardConfigForScopeCheck();
      if (localConfig) {
        const usage = this._countScopeUsageInNode(localConfig, scopeId);
        if (usage > 1) return true;
      }
      if (!this._hass?.callWS) return false;
      try {
        const wsPayload = { type: "lovelace/config" };
        const urlPath =
          this._hass?.lovelace?.config?.url_path ||
          this._hass?.lovelace?.config?.urlPath ||
          this._hass?.lovelace?.urlPath;
        if (typeof urlPath === "string" && urlPath.trim()) {
          wsPayload.url_path = urlPath.trim();
        }
        const wsConfig = await this._hass.callWS(wsPayload);
        if (!wsConfig || typeof wsConfig !== "object") return false;
        const usage = this._countScopeUsageInNode(wsConfig, scopeId);
        return usage > 1;
      } catch (_err) {
        return false;
      }
    }

    _normalizeMultiSelectionConfig(selection, devices, legacyOrder, knownDeviceIds) {
      const ids = devices.map((device) => device?.deviceId).filter(Boolean);
      const valid = new Set(ids);
      const sourceObject =
        selection && typeof selection === "object" && !Array.isArray(selection)
          ? selection
          : null;
      const sourceArray = Array.isArray(selection) ? selection : null;
      const sourceOrder = Array.isArray(legacyOrder) ? legacyOrder : [];
      const order = [];
      const seen = new Set();
      const map = {};
      const push = (deviceId, rawVisible) => {
        if (!valid.has(deviceId) || seen.has(deviceId)) return;
        seen.add(deviceId);
        order.push(deviceId);
        map[deviceId] =
          rawVisible === undefined ? true : Boolean(rawVisible);
      };
      for (const deviceId of sourceOrder) {
        push(deviceId, undefined);
      }
      if (sourceArray) {
        for (const item of sourceArray) {
          if (typeof item === "string") {
            push(item, true);
            continue;
          }
          const deviceId =
            item && typeof item === "object" ? item.device_id : null;
          if (!deviceId) continue;
          push(deviceId, item.visible);
        }
      } else if (sourceObject) {
        for (const [deviceId, rawVisible] of Object.entries(sourceObject)) {
          push(deviceId, rawVisible);
        }
      }
      // Same rule as _getConfiguredVisibleDevices(): a device with no
      // explicit config entry defaults to visible only if the backend's
      // known-device baseline for this scope already includes it.
      for (const deviceId of ids) {
        push(deviceId, knownDeviceIds ? knownDeviceIds.has(deviceId) : true);
      }
      return { order, map };
    }

    _serializeMultiSelection(order, selectionMap) {
      return order
        .filter((deviceId) => Boolean(deviceId))
        .map((deviceId) => ({
          device_id: deviceId,
          visible: Boolean(selectionMap[deviceId]),
        }));
    }

    async _resolveMultiDevices() {
      if (!this._hass) return [];
      const [devices, entities] = await Promise.all([
        this._hass.callWS({ type: "config/device_registry/list" }),
        this._hass.callWS({ type: "config/entity_registry/list" }),
      ]);
      return devices
        .filter((device) => {
          const domainIdentifiers = (device.identifiers || []).filter(
            (identifier) => identifier[0] === DOMAIN
          );
          if (domainIdentifiers.length === 0) return false;
          return !domainIdentifiers.some(
            (identifier) => identifier[1] === CALL_FOR_HEAT_AGGREGATE_ID
          );
        })
        .map((device) => {
          const deviceId = device.id;
          const thermostatEntityId = findThermostatEntityId(device);
          const icon =
            this._hass?.states?.[thermostatEntityId]?.attributes?.icon ||
            "mdi:thermostat";
          return {
            deviceId,
            label: computeLabel(device),
            icon,
            thermostatEntityId,
            boostActiveEntityId: findEntityId(
              entities,
              deviceId,
              BOOST_ACTIVE_SUFFIX,
              "binary_sensor"
            ),
            boostFinishEntityId: findEntityId(
              entities,
              deviceId,
              BOOST_FINISH_SUFFIX
            ),
          };
        })
        .filter(
          (device) =>
            Boolean(device.deviceId) &&
            Boolean(device.thermostatEntityId) &&
            Boolean(device.boostActiveEntityId) &&
            Boolean(device.boostFinishEntityId)
        )
        .sort((a, b) =>
          String(a.label || "").localeCompare(String(b.label || ""), undefined, {
            sensitivity: "base",
            numeric: true,
          })
        );
    }

    async _getMultiDevices() {
      if (this._multiDevices.length > 0) {
        return this._multiDevices;
      }
      if (this._multiDevicesPromise) {
        return this._multiDevicesPromise;
      }
      this._multiDevicesPromise = this._resolveMultiDevices()
        .then((devices) => {
          this._multiDevices = devices;
          this._multiDevicesPromise = null;
          return devices;
        })
        .catch((err) => {
          this._multiDevicesPromise = null;
          throw err;
        });
      return this._multiDevicesPromise;
    }

    async _renderMultiSettings() {
      if (!this._multiSettings || !this._hass) return;
      const renderToken = ++this._multiRenderToken;
      const shouldShowLoading =
        this._multiDevices.length === 0 && !this._multiDevicesPromise;
      if (shouldShowLoading) {
        this._multiSettings.innerHTML = "";
      }

      const helper = document.createElement("div");
      helper.classList.add("editor-help");
      helper.textContent =
        "Show or hide thermostats on the multiple thermostats card.";
      const scopeRow = this._buildScopeEditorRow();
      const showScopeRow = await this._shouldShowScopeEditor();
      if (renderToken !== this._multiRenderToken) return;
      if (shouldShowLoading) {
        this._multiSettings.append(helper);
        if (showScopeRow) this._multiSettings.append(scopeRow);
        const loading = document.createElement("div");
        loading.classList.add("editor-help");
        loading.textContent = "Loading thermostats...";
        this._multiSettings.append(loading);
      }

      try {
        const devices = await this._getMultiDevices();
        if (renderToken !== this._multiRenderToken) return;
        this._multiDevices = devices;
        this._multiSettings.innerHTML = "";
        this._multiSettings.append(helper);
        if (showScopeRow) this._multiSettings.append(scopeRow);

        if (devices.length === 0) {
          const empty = document.createElement("div");
          empty.classList.add("editor-help");
          empty.textContent = "No Thermostat Boost devices found.";
          this._multiSettings.append(empty);
          return;
        }

        const scopeId = normalizePickerScopeId(this._config?.selection_scope_id);
        const knownDeviceIds = await ensureKnownDeviceIds(
          this._hass,
          scopeId,
          devices.map((device) => device.deviceId).filter(Boolean)
        );
        if (renderToken !== this._multiRenderToken) return;

        const normalizedSelection = this._normalizeMultiSelectionConfig(
          this._config?.multi_selection,
          devices,
          this._config?.multi_order,
          knownDeviceIds
        );
        const selection = normalizedSelection.map;
        const byId = new Map(
          devices
            .filter((device) => Boolean(device?.deviceId))
            .map((device) => [device.deviceId, device])
        );
        const orderedDevices = normalizedSelection.order
          .map((deviceId) => byId.get(deviceId))
          .filter(Boolean);
        const card = document.createElement("ha-card");
        card.classList.add("multi-card");
        let draggedDeviceId = null;

        for (const [index, device] of orderedDevices.entries()) {
          const deviceId = device.deviceId;
          const row = document.createElement("div");
          row.classList.add("multi-row");
          row.draggable = true;

          row.addEventListener("dragstart", (event) => {
            draggedDeviceId = deviceId;
            row.classList.add("dragging");
            if (event?.dataTransfer) {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", deviceId);
            }
          });
          row.addEventListener("dragend", () => {
            draggedDeviceId = null;
            row.classList.remove("dragging");
            card
              .querySelectorAll(".multi-row.drop-target")
              .forEach((node) => node.classList.remove("drop-target"));
          });
          row.addEventListener("dragover", (event) => {
            event.preventDefault();
            row.classList.add("drop-target");
            if (event?.dataTransfer) {
              event.dataTransfer.dropEffect = "move";
            }
          });
          row.addEventListener("dragleave", () => {
            row.classList.remove("drop-target");
          });
          row.addEventListener("drop", (event) => {
            event.preventDefault();
            row.classList.remove("drop-target");
            if (!draggedDeviceId || draggedDeviceId === deviceId) return;
            const currentOrder = orderedDevices
              .map((entry) => entry.deviceId)
              .filter(Boolean);
            const fromIndex = currentOrder.indexOf(draggedDeviceId);
            const toIndex = index;
            if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
            const nextOrder = [...currentOrder];
            const [moved] = nextOrder.splice(fromIndex, 1);
            nextOrder.splice(toIndex, 0, moved);
            const nextSelection = {};
            for (const orderedId of nextOrder) {
              nextSelection[orderedId] = Boolean(selection[orderedId]);
            }
            this._valueChanged({
              multi_selection: this._serializeMultiSelection(
                nextOrder,
                nextSelection
              ),
            });
          });

          const main = document.createElement("div");
          main.classList.add("multi-main");

          const handle = document.createElement("ha-icon");
          handle.classList.add("multi-handle");
          handle.setAttribute("icon", "mdi:drag-vertical");

          const label = document.createElement("div");
          label.classList.add("multi-label");

          const icon = document.createElement("ha-icon");
          icon.setAttribute("icon", device.icon || "mdi:thermostat");

          const text = document.createElement("span");
          text.textContent = device.label || "Thermostat";

          label.append(icon, text);
          main.append(handle, label);

          const toggle = document.createElement("ha-switch");
          toggle.checked = Boolean(selection[deviceId]);
          toggle.addEventListener("change", (event) => {
            const nextSelection = {};
            for (const orderedId of normalizedSelection.order) {
              nextSelection[orderedId] =
                orderedId === deviceId
                  ? Boolean(event?.target?.checked)
                  : Boolean(selection[orderedId]);
            }
            this._valueChanged({
              multi_selection: this._serializeMultiSelection(
                normalizedSelection.order,
                nextSelection
              ),
            });
          });

          row.append(main, toggle);
          card.append(row);
        }

        this._multiSettings.append(card);
      } catch (_err) {
        if (renderToken !== this._multiRenderToken) return;
        this._multiSettings.innerHTML = "";
        this._multiSettings.append(helper);
        if (showScopeRow) this._multiSettings.append(scopeRow);
        const error = document.createElement("div");
        error.classList.add("editor-help");
        error.textContent = "Unable to resolve Thermostat Boost devices.";
        this._multiSettings.append(error);
      }
    }

    _valueChanged(value) {
      if (value === undefined || value === null) return;
      if (!this._config) {
        this._config = {
          type: `custom:${CARD_TYPE}`,
        };
      }
      const next = { ...this._config };
      const previousMode = this._getCurrentMode();

      if (typeof value === "object" && !Array.isArray(value)) {
        if ("card_mode" in value) {
          next.card_mode = value.card_mode;
        }
        if ("device_id" in value) {
          next.device_id = value.device_id;
        }
        if ("use_scheduler_component_card" in value) {
          next.use_scheduler_component_card = Boolean(
            value.use_scheduler_component_card
          );
        }
        if ("multi_selection" in value) {
          next.multi_selection = value.multi_selection;
        }
        if ("selection_scope_id" in value) {
          next.selection_scope_id = normalizePickerScopeId(
            value.selection_scope_id
          );
        }
      } else if (typeof value === "string") {
        next.device_id = value;
      } else if (typeof value === "boolean") {
        next.use_scheduler_component_card = value;
      } else {
        return;
      }

      const nextMode =
        typeof next.card_mode === "string" && next.card_mode.trim()
          ? next.card_mode.trim()
          : previousMode;
      next.card_mode = nextMode;

      if (nextMode !== CARD_MODE_OVERVIEW) {
        delete next.device_id;
        delete next.entity_id;
        delete next.use_scheduler_component_card;
      } else if (next.use_scheduler_component_card === undefined) {
        next.use_scheduler_component_card = true;
      }

      if (nextMode !== CARD_MODE_OVERVIEW) {
        delete next.entity_id;
      }
      if (nextMode !== CARD_MODE_MULTI) {
        delete next.multi_selection;
      }
      if (nextMode === CARD_MODE_MULTI) {
        next.selection_scope_id = normalizePickerScopeId(
          next.selection_scope_id || this._generateSelectionScopeId()
        );
      } else {
        delete next.selection_scope_id;
      }
      next.type = `custom:${CARD_TYPE}`;
      delete next.multi_order;
      if (JSON.stringify(next) === JSON.stringify(this._config)) return;
      this._config = next;
      this.dispatchEvent(
        new CustomEvent("config-changed", {
          detail: { config: this._config },
          bubbles: true,
          composed: true,
        })
      );
      this._renderForm();
    }

    async _updateSchedulerWarning(mode = this._getCurrentMode()) {
      if (!this._warning) return;
      const deviceId = this._config?.device_id;
      const useSchedulerComponentCard =
        this._config?.use_scheduler_component_card !== false;
      if (
        !this._hass ||
        mode !== CARD_MODE_OVERVIEW ||
        !deviceId ||
        useSchedulerComponentCard
      ) {
        this._warning.style.display = "none";
        this._warning.textContent = "";
        return;
      }

      const token = ++this._schedulerWarningToken;
      try {
        const hasSchedules = await this._deviceHasAssignedSchedules(deviceId);
        if (token !== this._schedulerWarningToken) return;
        if (hasSchedules === true) {
          this._warning.textContent =
            "The thermostat you're adding has schedules assigned to it. It is strongly recommended to include the Scheduler card to avoid confusion.";
          this._warning.style.display = "block";
          return;
        }
        if (hasSchedules === false) {
          this._warning.style.display = "none";
          this._warning.textContent = "";
        }
      } catch (_err) {
        // Keep silent in editor, but clear stale text if detection hard-fails.
        this._warning.style.display = "none";
        this._warning.textContent = "";
      }
    }

    async _deviceHasAssignedSchedules(deviceId) {
      const devices = await this._hass.callWS({
        type: "config/device_registry/list",
      });

      const device = devices.find((entry) => entry.id === deviceId);
      if (!device) return false;
      const thermostatEntityId = findThermostatEntityId(device);
      if (!thermostatEntityId) return false;
      const thermostatName =
        this._hass.states?.[thermostatEntityId]?.attributes?.friendly_name || "";
      const thermostatNameLower =
        typeof thermostatName === "string" ? thermostatName.toLowerCase() : "";

      const matchesAssignedEntities = (assigned) => {
        if (typeof assigned === "string") {
          return assigned === thermostatEntityId;
        }
        if (Array.isArray(assigned)) {
          return assigned.some(
            (entityId) =>
              typeof entityId === "string" && entityId === thermostatEntityId
          );
        }
        return false;
      };

      const matchesTags = (tags) => {
        if (!thermostatNameLower) return false;
        if (typeof tags === "string") {
          return tags.toLowerCase().includes(thermostatNameLower);
        }
        if (Array.isArray(tags)) {
          return tags.some(
            (tag) =>
              typeof tag === "string" &&
              tag.toLowerCase().includes(thermostatNameLower)
          );
        }
        return false;
      };

      let inspectedSchedulerAssignments = false;
      for (const [entityId, state] of Object.entries(this._hass.states || {})) {
        if (!entityId.startsWith("switch.")) continue;
        const attrs = state?.attributes || {};
        const assigned = attrs.entities;
        const hasAssignmentData = assigned !== undefined && assigned !== null;
        const hasTagData = attrs.tags !== undefined && attrs.tags !== null;
        if (!hasAssignmentData && !hasTagData) continue;
        inspectedSchedulerAssignments = true;

        if (matchesAssignedEntities(assigned)) {
          return true;
        }
        if (matchesTags(attrs.tags)) {
          return true;
        }
      }
      // Null indicates scheduler assignment data could not be read reliably.
      return inspectedSchedulerAssignments ? false : null;
    }
  }

  if (!customElements.get(CARD_TYPE)) {
    customElements.define(CARD_TYPE, ThermostatBoostCard);
  }
  if (!customElements.get("thermostat-boost-countdown")) {
    customElements.define(
      "thermostat-boost-countdown",
      ThermostatBoostCountdownCard
    );
  }
  if (!customElements.get("thermostat-boost-device-picker")) {
    customElements.define(
      "thermostat-boost-device-picker",
      ThermostatBoostDevicePickerCard
    );
  }
  if (!customElements.get("thermostat-boost-card-editor")) {
    customElements.define("thermostat-boost-card-editor", ThermostatBoostCardEditor);
  }
  if (!customElements.get(INTERNAL_ALL_CARD_TYPE)) {
    customElements.define(INTERNAL_ALL_CARD_TYPE, ThermostatBoostAllCard);
  }
  if (!customElements.get(INTERNAL_CANCEL_ALL_CARD_TYPE)) {
    customElements.define(
      INTERNAL_CANCEL_ALL_CARD_TYPE,
      ThermostatBoostCancelAllCard
    );
  }

  const getThermostatBoostDeviceIdForEntity = (hass, entityId) => {
    if (!hass || !entityId) {
      return null;
    }

    const entityEntry = hass.entities?.[entityId];
    const deviceId = entityEntry?.device_id;
    if (!deviceId) return null;

    const devices = hass.devices;
    const deviceEntries = Array.isArray(devices)
      ? devices
      : devices && typeof devices === "object"
        ? Object.values(devices)
        : [];
    const device = deviceEntries.find((entry) => entry?.id === deviceId);
    if (!device) return null;

    const identifiers = Array.isArray(device?.identifiers)
      ? device.identifiers
      : [];
    const isThermostatBoostDevice = identifiers.some(
      (identifier) =>
        Array.isArray(identifier) &&
        identifier[0] === DOMAIN
    );
    return isThermostatBoostDevice ? deviceId : null;
  };

  window.customCards = window.customCards || [];
  if (!window.customCards.some((card) => card.type === CARD_TYPE)) {
    window.customCards.push({
      type: CARD_TYPE,
      name: "Thermostat Boost",
      description:
        "Thermostat Boost card with overview, multiple thermostat, and cancel-all modes",
      getEntitySuggestion: (hass, entityId) => {
        const deviceId = getThermostatBoostDeviceIdForEntity(hass, entityId);
        if (!deviceId) {
          return null;
        }

        return {
          config: {
            type: `custom:${CARD_TYPE}`,
            card_mode: CARD_MODE_OVERVIEW,
            device_id: deviceId,
          },
        };
      },
    });
  }

  window.__thermostatBoostCardVersion = VERSION;
  if (window?.console?.info) {
    console.info(`Thermostat Boost Card v${VERSION} loaded`);
  }
})();
