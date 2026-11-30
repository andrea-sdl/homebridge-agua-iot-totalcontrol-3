import { randomUUID } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { Agua, CloudError } from './cloud.js';
import { StoveMap } from './registers.js';

async function credentials(storage) {
  const handle = await open(join(storage, 'extraflame-credentials.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  let account;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 8192 || (stat.mode & 0o077) !== 0) {
      throw new Error('Credentials must be a private file (mode 600)');
    }
    account = JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
  if (![account.email, account.password].every(value => typeof value === 'string' && value.length)) {
    throw new Error('Missing Total Control credentials');
  }
  const appFile = join(storage, 'extraflame-app-id');
  let appId;
  try {
    appId = (await readFile(appFile, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    appId = randomUUID();
    await writeFile(appFile, appId, { flag: 'wx', mode: 0o600 });
  }
  if (!/^[a-f0-9-]{36}$/i.test(appId)) throw new Error('Invalid saved app identity');
  return { email: account.email, password: account.password, appId };
}

export default function register(api) {
  api.registerAccessory('homebridge-extraflame', 'Extraflame', Thermostat);
}

export class Thermostat {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.name = config.stoveName;
    const seconds = config.pollSeconds ?? 300;
    if (typeof this.name !== 'string' || !this.name.trim() || !Number.isInteger(seconds) ||
        seconds < 120 || seconds > 1800) throw new Error('Check stoveName and pollSeconds');
    this.interval = seconds * 1000;
    this.abort = new AbortController();
    this.failures = 0;
    this.char = api.hap.Characteristic;
    const { Service } = api.hap;
    this.info = new Service.AccessoryInformation()
      .setCharacteristic(this.char.Manufacturer, 'La Nordica-Extraflame')
      .setCharacteristic(this.char.Model, 'Total Control 3.0');
    this.service = new Service.Thermostat(config.name);
    this.fields = {
      current: this.char.CurrentHeatingCoolingState,
      mode: this.char.TargetHeatingCoolingState,
      temperature: this.char.CurrentTemperature,
      setpoint: this.char.TargetTemperature,
    };
    for (const [field, type] of Object.entries(this.fields)) {
      const characteristic = this.service.getCharacteristic(type);
      characteristic.onGet(() => this.latest()[field]);
      if (field === 'mode' || field === 'setpoint') characteristic.onSet(value => this.set(field, value));
    }
    this.service.getCharacteristic(this.char.TargetHeatingCoolingState).setProps({ validValues: [0, 1] });
    this.service.getCharacteristic(this.char.CurrentHeatingCoolingState).setProps({ validValues: [0, 1] });
    api.on('didFinishLaunching', () => this.refresh());
    api.on('shutdown', () => {
      this.abort.abort();
      clearTimeout(this.timer);
    });
  }

  getServices() {
    return [this.info, this.service];
  }

  unavailable() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  latest() {
    if (!this.state || Date.now() - this.readAt > 2 * this.interval) throw this.unavailable();
    return this.state;
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.abort.signal.aborted) this.timer = setTimeout(() => this.refresh(), Math.min(ms, 2147483647));
  }

  invalidate() {
    this.state = undefined;
    for (const type of Object.values(this.fields)) this.service.updateCharacteristic(type, this.unavailable());
  }

  async refresh() {
    if (this.busy || this.abort.signal.aborted) return;
    this.busy = true;
    try {
      if (!this.cloud) {
        const account = await credentials(this.api.user.storagePath());
        this.cloud = new Agua(account, this.abort.signal);
      }
      if (!this.map || this.failures >= 2) {
        const device = await this.cloud.discover(this.name);
        if (this.ids && (this.ids.id_device !== device.ids.id_device || this.ids.id_product !== device.ids.id_product)) {
          throw new Error('Selected stove identity changed');
        }
        this.ids = device.ids;
        this.map = new StoveMap(device.registers);
      }
      const state = this.map.snapshot(await this.cloud.read(this.ids));
      this.service.getCharacteristic(this.char.TargetTemperature).setProps({
        minValue: state.min, maxValue: state.max, minStep: state.step,
      });
      this.state = state;
      this.readAt = Date.now();
      for (const [field, type] of Object.entries(this.fields)) this.service.updateCharacteristic(type, state[field]);
      if (this.failures) this.log.info('Stove readings restored.');
      this.failures = 0;
    } catch (error) {
      this.invalidate();
      this.failures++;
      if (!this.abort.signal.aborted && this.failures === 1) {
        let reason = 'Check the connection, stove name and supported register map.';
        if (!this.cloud) reason = 'Check extraflame-credentials.json, file permissions and app ID.';
        if (error instanceof CloudError) reason = error.message;
        this.log.warn('Stove unavailable. ' + reason);
      }
    } finally {
      this.busy = false;
      const backoff = Math.min(3600000, this.interval * 2 ** Math.min(this.failures, 5));
      this.schedule(Math.max(backoff, (this.cloud?.retryAt ?? 0) - Date.now()));
    }
  }

  async set(field, value) {
    const state = this.latest();
    if (this.busy || this.abort.signal.aborted) throw this.unavailable();
    if (value === state[field]) return;
    const now = Date.now();
    if (now < this.nextWriteAt) throw this.unavailable();
    let command;
    try {
      command = this.map.command(state, field, value);
    } catch {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    this.busy = true;
    this.nextWriteAt = now + 30000;
    clearTimeout(this.timer);
    try {
      await this.cloud.write(this.ids, command);
    } catch {
      throw this.unavailable();
    } finally {
      this.invalidate();
      this.busy = false;
      this.schedule(Math.max(3000, this.cloud.retryAt - Date.now()));
    }
  }
}
