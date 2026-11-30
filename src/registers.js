// Evaluate only the arithmetic formats understood by this adapter.
function scale(formula) {
  const value = formula?.replaceAll(' ', '');
  if (value === '#') return 1;
  const match = /^#([*/])(\d+(?:\.\d+)?)$/.exec(value);
  if (!match || Number(match[2]) <= 0) throw new Error('Unsupported register formula');
  if (match[1] === '*') return Number(match[2]);
  return 1 / Number(match[2]);
}

function readValue(register, buffer) {
  const word = buffer.get(register.offset);
  if (!Number.isInteger(word) || word < 0 || word > 65535 || word === 0x8000) {
    throw new Error('Stove reading unavailable');
  }
  return (word & register.mask) * scale(register.formula);
}

const off = new Set(['OFF', 'STOP', 'SHUT OFF', 'FINAL CLEANING', 'CLEANING FINAL']);
const idle = new Set(['ECO STOP', 'STANDBY', 'STAND BY', 'STAND-BY']);
const heating = new Set(['ON', 'WORK', 'WORKING', 'HEATING', 'START', 'IGNITION', 'LOAD PELLET',
  'FLAME LIGHT', 'CLEANING FIRE-POT', 'MODULATION', 'MODULATE']);

function options(register) {
  return (register.enc_val ?? []).filter(item => item.lang === 'ENG');
}

export class StoveMap {
  constructor(registers) {
    this.keys = new Map();
    for (const register of registers) {
      const key = register.reg_key.toLowerCase();
      if (this.keys.has(key)) throw new Error('Duplicate stove register');
      this.keys.set(key, register);
    }
  }

  get(key) {
    const reg = this.keys.get(key);
    if (!reg || !Number.isInteger(reg.offset) || reg.offset < 0 ||
        !Number.isInteger(reg.mask) || reg.mask <= 0 || reg.mask > 65535) {
      throw new Error('Unsupported stove register');
    }
    return reg;
  }

  snapshot(buffer) {
    const status = this.get('status_get');
    const code = readValue(status, buffer);
    const label = options(status).find(option => option.value === code)?.description?.trim().toUpperCase();
    let mode = 0;
    let current = 0;
    if (heating.has(label)) {
      mode = 1;
      current = 1;
    } else if (idle.has(label)) {
      mode = 1;
    } else if (!off.has(label) && !(code === 0 && !label)) {
      throw new Error('Stove alarm or unrecognized state');
    }
    for (const zone of ['temp_air', 'temp_air_palm']) {
      if (!this.keys.has(zone + '_get') || !this.keys.has(zone + '_set')) continue;
      if (this.keys.has(zone + '_enable')) {
        const enable = this.get(zone + '_enable');
        const value = readValue(enable, buffer);
        const allowed = enable.enable_val ?? [{ value: 1 }];
        if (!allowed.some(entry => entry.value === value)) continue;
      }
      const target = this.get(zone + '_set');
      const min = Math.max(0, target.set_min);
      const max = Math.min(100, target.set_max);
      const step = target.step ?? 1;
      const temperature = readValue(this.get(zone + '_get'), buffer);
      const setpoint = readValue(target, buffer);
      if (![target.set_min, target.set_max, min, max, step].every(Number.isFinite) ||
          min >= max || step <= 0 || temperature < -270 || temperature > 100 ||
          setpoint < min || setpoint > max) throw new Error('Unsupported thermostat range');
      return { current, mode, temperature, setpoint, min, max, step, target };
    }
    throw new Error('No supported room thermostat on this stove');
  }

  command(state, field, value) {
    let register;
    let requested;
    if (field === 'mode') {
      if (value !== 0 && value !== 1) throw new Error('Expected Off or Heat');
      register = this.get('status_managed_get');
      const label = value === 1 ? 'ON' : 'OFF';
      const matches = options(register).filter(option => option.description.trim().toUpperCase() === label);
      if (matches.length !== 1) throw new Error('Missing power command in device map');
      requested = matches[0].value;
    } else if (field === 'setpoint') {
      register = state.target;
      if (!Number.isFinite(value) || value < state.min || value > state.max ||
          !Number.isInteger((value - register.set_min) / state.step)) throw new Error('Invalid target temperature');
      requested = value;
    } else {
      throw new Error('Unsupported control');
    }
    const raw = requested * scale(register.formula_inverse);
    if (register.readonly !== false || register.is_hex || register.is_word || register.big_endian ||
        !Number.isFinite(register.set_min) || !Number.isFinite(register.set_max) ||
        requested < register.set_min || requested > register.set_max ||
        !Number.isInteger(raw) || raw < 0 || raw > 255 || (raw & register.mask) !== raw ||
        raw * scale(register.formula) !== requested) throw new Error('Unsupported write encoding');
    return { offset: register.offset, mask: register.mask, raw };
  }
}
