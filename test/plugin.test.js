import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import * as hap from '@homebridge/hap-nodejs';
import { Agua } from '../src/cloud.js';
import { StoveMap } from '../src/registers.js';
import register from '../src/index.js';

function registerMap() {
  const base = { formula: '#', formula_inverse: '#', mask: 65535, readonly: false, set_min: 0, set_max: 255 };
  const options = descriptions => descriptions.map(([value, description]) => ({ value, description, lang: 'ENG' }));
  return [
    { ...base, reg_key: 'status_get', offset: 1, enc_val: options([[0, 'OFF'], [4, 'WORK'], [8, 'ALARM']]) },
    { ...base, reg_key: 'status_managed_get', offset: 2, enc_val: options([[85, 'ON'], [170, 'OFF']]) },
    { ...base, reg_key: 'temp_air_get', offset: 3, formula: '#/2' },
    { ...base, reg_key: 'temp_air_set', offset: 4, formula: '#/2', formula_inverse: '#*2', step: 0.5, set_min: 7, set_max: 40 },
  ];
}

function buffer() {
  return new Map([[1, 4], [3, 41], [4, 42]]);
}

test('device map determines readings, allowed setpoints and power codes', () => {
  const map = new StoveMap(registerMap());
  const state = map.snapshot(buffer());
  assert.equal(state.temperature, 20.5);
  assert.equal(state.mode, 1);
  assert.equal(state.setpoint, 21);
  assert.deepEqual(map.command(state, 'setpoint', 21.5), { offset: 4, mask: 65535, raw: 43 });
  assert.equal(map.command(state, 'mode', 0).raw, 170);
  assert.equal(map.command(state, 'mode', 1).raw, 85);
  for (const invalid of [NaN, 6, 41, 21.25, '21']) assert.throws(() => map.command(state, 'setpoint', invalid));
});

test('unsupported registers, read failures and alarm states fail closed', () => {
  const map = new StoveMap(registerMap());
  for (const [offset, value] of [[1, 8], [1, 99], [3, 0x8000]]) {
    assert.throws(() => map.snapshot(buffer().set(offset, value)));
  }
  const state = map.snapshot(buffer());
  state.target.formula_inverse = 'process.exit()';
  assert.throws(() => map.command(state, 'setpoint', 22));
  assert.throws(() => new StoveMap([...registerMap(), registerMap()[0]]));
  map.get('status_managed_get').readonly = true;
  assert.throws(() => map.command(state, 'mode', 0));
});

function mockCloud(respond) {
  const calls = [];
  const fetcher = async (url, options) => {
    assert.equal(new URL(url).origin, 'https://extraflame.agua-iot.com');
    assert.equal(options.redirect, 'error');
    const path = new URL(url).pathname;
    calls.push({ path, options });
    const result = respond(path, options, calls.length);
    if (result instanceof Response) return result;
    return Response.json(result);
  };
  const cloud = new Agua({ email: 'test@example.invalid', password: 'example', appId: 'test' },
    new AbortController().signal, fetcher, async () => {});
  return { calls, cloud };
}

test('authenticates, selects the account device and map, then reads a completed job', async () => {
  const responses = {
    '/appSignup': {}, '/userLogin': { token: 'session', refresh_token: 'refresh' },
    '/deviceList': { device: [{ name: 'Den', id_device: 12, id_product: 3 }] },
    '/deviceGetInfo': { device_info: [{ id_registers_map: 5 }] },
    '/deviceGetRegistersMap': { device_registers_map: { registers_map: [{ id: 5, registers: registerMap() }] } },
    '/deviceGetBufferReading': { idRequest: 'job-1' },
    '/deviceJobStatus/job-1': { jobAnswerStatus: 'completed', jobAnswerData: { Items: [1], Values: [4] } },
  };
  const { cloud, calls } = mockCloud(path => responses[path]);
  const device = await cloud.discover('Den');
  assert.equal((await cloud.read(device.ids)).get(1), 4);
  assert.equal(calls[1].options.headers.Authorization, 'test');
  assert.equal(calls[2].options.headers.Authorization, 'session');
  responses['/deviceList'].device.push(responses['/deviceList'].device[0]);
  await assert.rejects(cloud.discover('Den'), /one stove/);
});

test('refreshes a read session once and never replays a rejected write', async () => {
  const { cloud, calls } = mockCloud(path => {
    if (path === '/refreshToken') return { token: 'new' };
    return new Response(null, { status: 401 });
  });
  cloud.token = 'expired';
  cloud.refreshToken = 'refresh';
  await assert.rejects(cloud.call('/deviceList', {}), /401/);
  assert.deepEqual(calls.map(c => c.path), ['/deviceList', '/refreshToken', '/deviceList']);
  await assert.rejects(cloud.write({}, { offset: 2, raw: 85, mask: 65535 }), /401/);
  assert.equal(calls.length, 4);
});

test('honors server cooldown and caps job checks', async () => {
  const { cloud, calls } = mockCloud(() => new Response(null, { status: 429, headers: { 'Retry-After': '300' } }));
  await assert.rejects(cloud.request('/deviceList', {}), /429/);
  await assert.rejects(cloud.request('/deviceList', {}), /cooldown/);
  assert.equal(calls.length, 1);
  assert.ok(cloud.retryAt >= Date.now() + 299000);
  const pending = mockCloud(path => path.includes('Status') ? { jobAnswerStatus: 'waiting' } : { idRequest: 'job' });
  pending.cloud.token = 'token';
  await assert.rejects(pending.cloud.read({}), /did not complete/);
  assert.equal(pending.calls.length, 5);
});

test('HomeKit serves cached reads, skips duplicate writes and invalidates after an uncertain command', async t => {
  const api = Object.assign(new EventEmitter(), { hap });
  let device;
  api.registerAccessory = (_plugin, _name, Accessory) => {
    device = new Accessory({ info() {}, warn() {} }, { name: 'Stove', stoveName: 'Den' }, api);
  };
  register(api);
  t.after(() => api.emit('shutdown'));
  let reads = 0;
  let writes = 0;
  device.cloud = {
    retryAt: 0,
    discover: async () => ({ ids: { id_device: 12, id_product: 3 }, registers: registerMap() }),
    read: async () => { reads++; return buffer(); },
    write: async () => { writes++; throw new Error('Lost acknowledgement'); },
  };
  await device.refresh();
  const target = device.service.getCharacteristic(hap.Characteristic.TargetTemperature);
  assert.equal(await target.handleGetRequest(), 21);
  assert.equal(await target.handleGetRequest(), 21);
  assert.equal(reads, 1);
  await target.handleSetRequest(21);
  assert.equal(writes, 0);
  await assert.rejects(target.handleSetRequest(22));
  await assert.rejects(target.handleGetRequest());
  await assert.rejects(target.handleSetRequest(22));
  assert.equal(writes, 1);
});

test('submits one mapped write and waits for its acknowledgement', async () => {
  const { cloud, calls } = mockCloud((_path, _options, n) => {
    if (n === 1) return { idRequest: 'abc' };
    if (n === 2) return { jobAnswerStatus: 'waiting' };
    return { jobAnswerStatus: 'completed', jobAnswerData: { Cmd: 1 } };
  });
  cloud.token = 'token';
  await cloud.write({ id_device: 10, id_product: 3 }, { offset: 8, mask: 255, raw: 42 });
  assert.deepEqual(calls.map(c => c.path), ['/deviceRequestWriting', '/deviceJobStatus/abc', '/deviceJobStatus/abc']);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    id_device: 10, id_product: 3, Protocol: 'RWMSmaster', BitData: [8], Endianess: ['L'],
    Items: [8], Masks: [255], Values: [42],
  });
});

test('refuses job paths and incomplete buffers from the service', async () => {
  const invalid = mockCloud(() => ({ idRequest: '../other' }));
  invalid.cloud.token = 'token';
  await assert.rejects(invalid.cloud.read({}), /Invalid job ID/);
  assert.equal(invalid.calls.length, 1);
  const incomplete = mockCloud((_path, _options, n) => {
    if (n === 1) return { idRequest: 'abc' };
    return { jobAnswerStatus: 'completed', jobAnswerData: { Items: [1], Values: [] } };
  });
  incomplete.cloud.token = 'token';
  await assert.rejects(incomplete.cloud.read({}), /Incomplete device reading/);
});
