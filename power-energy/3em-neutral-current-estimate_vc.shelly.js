/**
 * @title 3EM neutral current estimate
 * @description Estimates the neutral conductor current of a Shelly 3EM-63 Gen3
 *   (or other three-phase EM without an N clamp) as the phasor sum of the
 *   three phase currents and shows it in a Number Virtual Component.
 * @status production
 * @link https://github.com/ALLTERCO/shelly-script-examples/blob/main/power-energy/3em-neutral-current-estimate_vc.shelly.js
 */

/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * 3EM Neutral Current Estimate
 *
 * Most three-phase Shelly energy meters (for example the Shelly 3EM-63 Gen3)
 * measure only the three phase currents. Their EM status has an `n_current`
 * field, but it stays null ("N/A" in the UI) because there is no sensor on
 * the neutral conductor. This script estimates it instead:
 *
 *   I_N = I_a + I_b + I_c   (phasor sum, phases 120 deg apart)
 *
 * Every phase current is split into an active part (I * PF) and a reactive
 * part (I * sqrt(1 - PF^2)), rotated by its phase angle (A = 0 deg,
 * B = -120 deg, C = +120 deg) and summed. The rotations use fixed cos/sin
 * constants, so no trigonometric functions are needed on the device.
 *
 * Assumptions:
 * - Phase order A-B-C.
 * - Power factors below 1 are lagging (inductive). The EM status does not
 *   report lead or lag.
 * - A phase with negative active power (export) has its current reversed.
 *
 * Accuracy and limits:
 * - Good for linear loads (resistive heaters, boilers, motors). Three equal
 *   resistive loads give 0 A, a single-phase load gives its own current.
 * - Electronic loads (LED drivers, chargers, PCs, TVs) draw harmonic
 *   currents. Their 3rd harmonics add up on the neutral instead of
 *   cancelling, and the EM status does not expose them. With many such loads
 *   the real neutral current can be HIGHER than this estimate.
 * - Treat the value as an unbalance indicator, not a measurement. Check it
 *   once against a clamp meter on the neutral conductor.
 * - A Shelly Pro 3EM with the optional fourth (N) clamp measures the neutral
 *   current directly and does not need this script.
 *
 * Tested:
 * - Shelly 3EM-63 Gen3 (3EM-63T), firmware 2.2.0, single household in a
 *   3 x 230/400 V network; script estimate matched a hand calculation of the same phase
 *   readings (e.g. A 0.28 A PF 0.75, B 0.145 A PF 0.69, C 1.357 A PF 0.92
 *   gives 1.13 A).
 *
 * Components Created:
 * - Number "Neutral current" (unit A, label view, cloud measurement). Found
 *   by name if it already exists, otherwise created with the next free id.
 * - Optional Group "Neutral current" (CONFIG.groupId) to show the value on
 *   the device's main page. Disabled by default because the helper replaces
 *   an existing group with the same id.
 *
 * Firmware: Gen2/Gen3 firmware with Virtual Component support.
 *
 * @see https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/EM
 * @see https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Virtual
 */


// ============================================================================
// VIRTUAL COMPONENT STANDARD HELPER
// ============================================================================
//
// Usage:
//
// var VIRTUAL_COMPONENTS = {
//   components: [
//     {
//       key: "soc",
//       type: "number",
//       id: 200, // optional; when omitted the helper creates the next free one
//       config: {
//         name: "Battery SOC",
//         min: 0,
//         max: 100,
//         unit: "%",
//         meta: { ui: { view: "progressbar" }, cloud: ["measurement"] }
//       }
//     },
//     {
//       key: "status",
//       type: "text",
//       config: {
//         name: "Status",
//         default_value: "",
//         persisted: false,
//         meta: { ui: { view: "label", maxLength: 255 }, cloud: ["log"] }
//       }
//     }
//   ],
//   groups: [
//     { id: 200, name: "Battery", components: ["soc", "status"] }
//   ]
// };
//
// ensureVirtualComponents(VIRTUAL_COMPONENTS, function(ok, vc) {
//   if (!ok) {
//     print("Virtual Component setup failed");
//     return;
//   }
//
//   vc.handles.soc.setValue(73);
//   vc.handles.status.setValue("ready");
// });
//
// Notes:
// - `key` is only the logical name inside your script.
// - `type` is a Shelly dynamic component type: number, boolean, text, enum,
//   button, group.
// - For fixed IDs, the helper checks whether the existing component config
//   matches. If not, it deletes and recreates it.
// - Without fixed IDs, the helper searches by type + config.name. If a matching
//   component exists and fits the config, it reuses it. If not, it creates a new
//   component and stores the assigned id.
// - The callback receives `vc.ids[key]`, `vc.keys[key]`, and `vc.handles[key]`.
// ============================================================================

function ensureVirtualComponents(manifest, done) {
  var VC_HELPER_DELAY_MS = 150;
  var state = {
    existing: [],
    ids: {},
    keys: {},
    handles: {},
    ok: true
  };

  function log(msg) {
    print("[VC] " + msg);
  }

  function componentKey(type, id) {
    return type + ":" + String(id);
  }


  function shallowConfigMatches(desired, current) {
    var k;

    if (!desired || !current) return false;

    for (k in desired) {
      if (k === "meta") {
        if (JSON.stringify(desired.meta) !== JSON.stringify(current.meta || {})) return false;
      } else if (typeof desired[k] === "object" && desired[k] !== null) {
        if (JSON.stringify(desired[k]) !== JSON.stringify(current[k])) return false;
      } else if (desired[k] !== current[k]) {
        return false;
      }
    }

    return true;
  }

  function normalizeComponent(spec) {
    if (!spec.config) spec.config = {};
    if (!spec.config.name) spec.config.name = spec.key;
    return spec;
  }

  function findExistingByName(type, name) {
    var i;
    var c;
    for (i = 0; i < state.existing.length; i++) {
      c = state.existing[i];
      if (c.type === type && c.name === name) return c;
    }
    return null;
  }

  function remember(spec, id) {
    var key = componentKey(spec.type, id);
    state.ids[spec.key] = id;
    state.keys[spec.key] = key;
    state.handles[spec.key] = Virtual.getHandle(key);
  }

  function getConfig(type, id) {
    return Shelly.getComponentConfig(type, id);
  }

  function deleteComponent(key, cb) {
    Shelly.call("Virtual.Delete", { key: key }, function(res, errCode, errMsg) {
      if (errCode !== 0) {
        log("Virtual.Delete skipped for " + key + ": " + String(errCode) + " " + String(errMsg));
      }
      Timer.set(VC_HELPER_DELAY_MS, false, cb);
    });
  }

  function addComponent(spec, cb) {
    var params = { type: spec.type, config: spec.config };
    if (spec.id !== undefined && spec.id !== null) params.id = spec.id;

    Shelly.call("Virtual.Add", params, function(res, errCode, errMsg) {
      var id;

      if (errCode !== 0) {
        log("Virtual.Add failed for " + spec.key + ": " + String(errCode) + " " + String(errMsg));
        state.ok = false;
        cb(false);
        return;
      }

      id = spec.id;
      if ((id === undefined || id === null) && res && res.id !== undefined) id = res.id;
      if (id === undefined || id === null) {
        log("Virtual.Add did not return id for " + spec.key);
        state.ok = false;
        cb(false);
        return;
      }

      remember(spec, id);
      log("Created " + state.keys[spec.key] + " " + spec.config.name);
      Timer.set(VC_HELPER_DELAY_MS, false, function() { cb(true); });
    });
  }

  function ensureOne(spec, cb) {
    var current;
    var existing;
    var key;

    spec = normalizeComponent(spec);

    if (spec.id !== undefined && spec.id !== null) {
      current = getConfig(spec.type, spec.id);
      key = componentKey(spec.type, spec.id);

      if (current) {
        if (shallowConfigMatches(spec.config, current)) {
          remember(spec, spec.id);
          cb(true);
          return;
        }

        log("Recreating mismatched " + key + " " + spec.config.name);
        deleteComponent(key, function() { addComponent(spec, cb); });
        return;
      }

      addComponent(spec, cb);
      return;
    }

    existing = findExistingByName(spec.type, spec.config.name);
    if (existing && shallowConfigMatches(spec.config, existing.config)) {
      remember(spec, existing.id);
      cb(true);
      return;
    }

    if (existing) {
      log("Existing " + existing.key + " does not fit " + spec.config.name + "; creating a new one");
    }
    addComponent(spec, cb);
  }

  function ensureList(index, cb) {
    var list = manifest.components || [];
    if (index >= list.length) {
      cb();
      return;
    }

    ensureOne(list[index], function() {
      Timer.set(VC_HELPER_DELAY_MS, false, function() {
        ensureList(index + 1, cb);
      });
    });
  }

  function createGroupConfig(name) {
    return { name: name, meta: { ui: { view: "group" } } };
  }

  function groupMembers(group) {
    var members = [];
    var i;
    var logicalKey;

    for (i = 0; i < group.components.length; i++) {
      logicalKey = group.components[i];
      if (state.keys[logicalKey]) members.push(state.keys[logicalKey]);
    }

    return members;
  }

  function ensureGroup(index, cb) {
    var groups = manifest.groups || [];
    var group;
    var cfg;
    var current;
    var key;

    if (index >= groups.length) {
      cb();
      return;
    }

    group = groups[index];
    cfg = createGroupConfig(group.name);
    key = componentKey("group", group.id);
    current = getConfig("group", group.id);

    function setMembersAndContinue() {
      Shelly.call("Group.Set", { id: group.id, value: groupMembers(group) }, function(res, errCode, errMsg) {
        if (errCode !== 0) {
          log("Group.Set failed for " + key + ": " + String(errCode) + " " + String(errMsg));
          state.ok = false;
        }
        Timer.set(VC_HELPER_DELAY_MS, false, function() { ensureGroup(index + 1, cb); });
      });
    }

    if (current && shallowConfigMatches(cfg, current)) {
      setMembersAndContinue();
      return;
    }

    function addGroup() {
      Shelly.call("Virtual.Add", { type: "group", id: group.id, config: cfg }, function(res, errCode, errMsg) {
        if (errCode !== 0) {
          log("Virtual.Add group failed for " + key + ": " + String(errCode) + " " + String(errMsg));
          state.ok = false;
          Timer.set(VC_HELPER_DELAY_MS, false, function() { ensureGroup(index + 1, cb); });
          return;
        }
        setMembersAndContinue();
      });
    }

    if (current) {
      deleteComponent(key, addGroup);
    } else {
      addGroup();
    }
  }

  function readExistingPage(offset, cb) {
    Shelly.call("Shelly.GetComponents", { dynamic_only: true, offset: offset }, function(res, errCode, errMsg) {
      var raw;
      var total;
      var i;
      var c;
      var cfg;
      var keyParts;

      if (errCode !== 0) {
        log("Shelly.GetComponents failed: " + String(errCode) + " " + String(errMsg));
        state.ok = false;
        cb();
        return;
      }

      raw = (res && res.components) ? res.components : [];
      total = res ? (res.total || raw.length) : raw.length;

      for (i = 0; i < raw.length; i++) {
        c = raw[i];
        cfg = c.config || {};
        keyParts = (c.key || "").split(":");
        state.existing.push({
          key: c.key || componentKey(c.type || keyParts[0], cfg.id),
          type: c.type || keyParts[0],
          id: cfg.id,
          name: cfg.name,
          config: cfg
        });
      }

      if (offset + raw.length < total && raw.length > 0) {
        readExistingPage(offset + raw.length, cb);
      } else {
        cb();
      }
    });
  }

  readExistingPage(0, function() {
    ensureList(0, function() {
      ensureGroup(0, function() {
        done(state.ok, {
          ids: state.ids,
          keys: state.keys,
          handles: state.handles
        });
      });
    });
  });
}

// ============================================================================
// CONFIGURATION
// ============================================================================

let CONFIG = {
  // EM component id (0 on single three-phase meters)
  emId: 0,
  // Update interval in milliseconds
  intervalMs: 5000,
  // Set to a free group id (e.g. 200) to also create a group that shows the
  // value on the main page. A group with this id is replaced. null = no group.
  groupId: null,
  // Print phase values and the estimate on every update
  debug: false,
};

// ============================================================================
// STATE
// ============================================================================

let state = {
  vcNeutral: null,
};

// Phase rotations as fixed constants (cos, sin):
// A = 0 deg, B = -120 deg, C = +120 deg
let ROT_A = { c: 1, s: 0 };
let ROT_B = { c: -0.5, s: -0.8660254 };
let ROT_C = { c: -0.5, s: 0.8660254 };

let VIRTUAL_COMPONENTS = {
  components: [
    {
      key: 'neutral',
      type: 'number',
      config: {
        name: 'Neutral current',
        default_value: 0,
        min: 0,
        max: 1000,
        persisted: false,
        meta: {
          ui: { view: 'label', unit: 'A', step: 0.01 },
          cloud: ['measurement'],
        },
      },
    },
  ],
  groups: [],
};

if (CONFIG.groupId !== null) {
  VIRTUAL_COMPONENTS.groups.push({
    id: CONFIG.groupId,
    name: 'Neutral current',
    components: ['neutral'],
  });
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

// Current of one phase as a phasor in the common reference
function phasePhasor(current, pf, power, rot) {
  let i = typeof current === 'number' ? current : 0;
  let p = typeof pf === 'number' ? Math.abs(pf) : 1;
  if (typeof power === 'number' && power < 0) i = -i;
  if (p > 1) p = 1;
  // Active part and lagging reactive part relative to the phase voltage
  let x = i * p;
  let y = -i * Math.sqrt(1 - p * p);
  return { re: x * rot.c - y * rot.s, im: x * rot.s + y * rot.c };
}

function estimateNeutral(st) {
  let a = phasePhasor(st.a_current, st.a_pf, st.a_act_power, ROT_A);
  let b = phasePhasor(st.b_current, st.b_pf, st.b_act_power, ROT_B);
  let c = phasePhasor(st.c_current, st.c_pf, st.c_act_power, ROT_C);
  let re = a.re + b.re + c.re;
  let im = a.im + b.im + c.im;
  return Math.round(Math.sqrt(re * re + im * im) * 100) / 100;
}

// ============================================================================
// MAIN LOGIC
// ============================================================================

function update() {
  Shelly.call('EM.GetStatus', { id: CONFIG.emId }, function (st, errCode, errMsg) {
    if (errCode !== 0 || !st) {
      print('EM.GetStatus failed [' + errCode + ']: ' + errMsg);
      return;
    }
    let n = estimateNeutral(st);
    if (CONFIG.debug) {
      print(
        'A ' + st.a_current + ' A pf ' + st.a_pf +
        ' | B ' + st.b_current + ' A pf ' + st.b_pf +
        ' | C ' + st.c_current + ' A pf ' + st.c_pf +
        ' | N est ' + n + ' A'
      );
    }
    state.vcNeutral.setValue(n);
  });
}

// ============================================================================
// INITIALIZATION
// ============================================================================

function init() {
  ensureVirtualComponents(VIRTUAL_COMPONENTS, function (ok, vc) {
    if (!ok || !vc.handles.neutral) {
      print('Virtual Component setup failed. Firmware with Virtual Components is required.');
      return;
    }
    state.vcNeutral = vc.handles.neutral;
    print('Neutral current estimate running, writing to ' + vc.keys.neutral);
    Timer.set(CONFIG.intervalMs, true, update);
    update();
  });
}

init();
