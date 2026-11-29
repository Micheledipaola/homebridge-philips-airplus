'use strict';

// Model profiles for purifiers controlled locally over CoAP. Keys and values
// come from kongo09/philips-airpurifier-coap (the "v1" key set: pwr, mode, om,
// pm25, iaql, aqil, uil, cl, fltsts0/1, flttotal0/1).
//
// The accessory works with numbers, so the device's string values are turned
// into numeric virtual properties here:
//   pwr "1"/"0"   -> pwr 1/0
//   mode + om     -> vmode (index into the profile's modes)
//   cl true/false -> cl 1/0

// Fallback filter lives (hours) when the device does not report flttotal*.
const PRE_FILTER_HOURS = 720;
const HEPA_FILTER_HOURS = 4800;

const BASE_PROPERTIES = {
  power: 'pwr',
  pm25: 'pm25',
  allergen_index: 'iaql',
  filter_clean_remaining: 'fltsts0',
  filter_clean_nominal: 'flttotal0',
  filter_replace_remaining: 'fltsts1',
  filter_replace_nominal: 'flttotal1',
  light_brightness: 'aqil',
  light_steps: [0, 25, 50, 75, 100],
  child_lock: 'cl',
};

const PORTS = { status: 'Status', control: 'Control', config: 'Config', filter_read: 'filtRd', filter_write: 'filtWr' };

const PROFILES = {
  // Series 4000i. Presets from kongo09 PhilipsAC4236.
  AC4236: {
    name: 'Philips AC4236 (local)',
    modes: { Auto: 0, Sleep: 1, Speed1: 2, Speed2: 3, Turbo: 4 },
    presets: {
      0: { pwr: '1', mode: 'AG' },
      1: { pwr: '1', mode: 'S', om: 's' },
      2: { pwr: '1', mode: 'M', om: '1' },
      3: { pwr: '1', mode: 'M', om: '2' },
      4: { pwr: '1', mode: 'T', om: 't' },
    },
    readMode(r) {
      const mode = String(r.mode ?? '').toUpperCase();
      const om = String(r.om ?? '').toLowerCase();
      if (mode === 'S' || mode === 'AS' || om === 's' || om === 'as') return 1; // Sleep, Sleep allergy
      if (mode === 'T' || om === 't') return 4;
      if (mode === 'M') return om === '2' ? 3 : om === '1' ? 2 : null;
      if (mode) return 0; // AG and the other automatic modes (P, A, B …)
      return null;
    },
  },
};

function num(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === true) return 1;
  if (v === false) return 0;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
}

function makeProfile(key, def) {
  const properties = { ...BASE_PROPERTIES, ...(def.modes && Object.keys(def.modes).length ? { mode: 'vmode' } : {}) };
  return {
    key,
    name: def.name,
    modes: def.modes || {},
    ports: PORTS,
    properties,
    local: true,
    /** Device status -> properties the accessory reads (raw keys are kept for the log). */
    fromDevice(r) {
      const out = { ...r };
      for (const k of ['pwr', 'pm25', 'iaql', 'aqil', 'cl', 'fltsts0', 'fltsts1', 'flttotal0', 'flttotal1']) {
        const v = num(r[k]);
        if (v === undefined) delete out[k];
        else out[k] = v;
      }
      if (r.fltsts0 !== undefined && out.flttotal0 === undefined) out.flttotal0 = PRE_FILTER_HOURS;
      if (r.fltsts1 !== undefined && out.flttotal1 === undefined) out.flttotal1 = HEPA_FILTER_HOURS;
      if (def.readMode) {
        const m = def.readMode(r);
        if (m !== null) out.vmode = m;
      }
      return out;
    },
    /** Values set by the accessory -> device control payload. */
    toDevice(p) {
      const out = {};
      for (const [k, v] of Object.entries(p || {})) {
        if (k === 'pwr') out.pwr = v ? '1' : '0';
        else if (k === 'vmode') Object.assign(out, (def.presets || {})[v] || {});
        else if (k === 'cl') out.cl = !!v;
        else if (k === 'aqil') out.aqil = Number(v);
        else out[k] = v;
      }
      return out;
    },
  };
}

/**
 * Profile for a configured model. Unknown models get power, PM2.5, allergen
 * index, filters, display and child lock (keys shared by the CoAP family) but no
 * fan speeds, whose values differ from model to model.
 */
function coapProfile(model) {
  const code = String(model || 'AC4236').trim().toUpperCase();
  const key = Object.keys(PROFILES).find((k) => code.startsWith(k));
  if (key) return makeProfile(key, PROFILES[key]);
  return makeProfile('generic', { name: `Philips ${code} (local)`, modes: {} });
}

const COAP_MODELS = Object.keys(PROFILES);

module.exports = { coapProfile, COAP_MODELS };
