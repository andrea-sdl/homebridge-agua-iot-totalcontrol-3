import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://extraflame.agua-iot.com';

export class CloudError extends Error {
  constructor(status) {
    super(`Agua returned HTTP ${status}`);
    this.status = status;
  }
}

export class Agua {
  constructor(credentials, signal, fetcher = fetch, delay = sleep) {
    this.credentials = credentials;
    this.signal = signal;
    this.fetcher = fetcher;
    this.delay = delay;
    this.retryAt = 0;
  }

  async request(path, body, headers = {}) {
    if (Date.now() < this.retryAt) throw new Error('Cloud request cooldown');
    const options = {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json',
        Origin: 'file://', id_brand: '1', customer_code: '195764', ...headers,
      },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(8000)]),
    };
    if (body !== undefined) {
      options.method = 'POST';
      options.body = JSON.stringify(body);
    }
    const response = await this.fetcher(origin + path, options);
    if (!response.ok) {
      if (response.status === 429 || response.status === 503) {
        const header = response.headers.get('retry-after');
        let deadline = Date.parse(header);
        if (header && /^\d+$/.test(header)) deadline = Date.now() + Number(header) * 1000;
        this.retryAt = Math.max(Date.now() + 60000, deadline || 0);
      }
      await response.body?.cancel();
      throw new CloudError(response.status);
    }
    if (path === '/appSignup') {
      await response.body?.cancel();
      return;
    }
    return response.json();
  }

  async login() {
    const { email, password, appId } = this.credentials;
    if (!this.registered) {
      await this.request('/appSignup', {
        phone_type: 'Android', phone_id: appId, phone_version: '1.0', language: 'en',
        id_app: appId, push_notification_token: appId, push_notification_active: false,
      });
      this.registered = true;
    }
    const result = await this.request('/userLogin', { email, password }, { local: 'true', Authorization: appId });
    this.setTokens(result);
  }

  setTokens(result) {
    if (typeof result.token !== 'string' || !result.token) throw new Error('Missing access token');
    this.token = result.token;
    if (result.refresh_token) this.refreshToken = result.refresh_token;
  }

  async renew() {
    if (this.refreshToken) {
      try {
        this.setTokens(await this.request('/refreshToken', { refresh_token: this.refreshToken }));
        return;
      } catch (error) {
        if (![401, 403].includes(error.status)) throw error;
        this.refreshToken = undefined;
      }
    }
    await this.login();
  }

  async call(path, body) {
    if (!this.token) await this.renew();
    const send = () => this.request(path, body, { local: 'false', Authorization: this.token });
    try {
      return await send();
    } catch (error) {
      if (error.status !== 401) throw error;
      this.token = undefined;
      // A lost or ambiguous command acknowledgement must never cause a second write.
      if (path === '/deviceRequestWriting') throw error;
      await this.renew();
      return send();
    }
  }

  async discover(name) {
    const { device } = await this.call('/deviceList', {});
    const matches = device.filter(item => item.name === name);
    if (matches.length !== 1) throw new Error('Expected one stove with the configured name');
    const { id_device, id_product } = matches[0];
    if (![id_device, id_product].every(id => (typeof id === 'string' && id.length > 0) || Number.isSafeInteger(id))) {
      throw new Error('Missing stove identity');
    }
    const ids = { id_device, id_product };
    const info = await this.call('/deviceGetInfo', ids);
    const mapId = info.device_info[0]?.id_registers_map;
    const catalog = await this.call('/deviceGetRegistersMap', { ...ids, last_update: '2018-06-03T08:59:54.043' });
    const maps = catalog.device_registers_map.registers_map.filter(map => mapId != null && map.id === mapId);
    if (maps.length !== 1) throw new Error('Stove register map unavailable');
    return { ids, registers: maps[0].registers };
  }

  async job(path, body) {
    const { idRequest } = await this.call(path, body);
    if (typeof idRequest !== 'string' || !/^[\w-]{1,128}$/.test(idRequest)) throw new Error('Invalid job ID');
    for (const ms of [1000, 2000, 3000, 4000]) {
      await this.delay(ms, undefined, { signal: this.signal });
      const job = await this.call('/deviceJobStatus/' + idRequest);
      if (job.jobAnswerStatus === 'completed') return job.jobAnswerData;
      if (job.jobAnswerStatus !== 'waiting') break;
    }
    throw new Error('Device job did not complete');
  }

  async read(ids) {
    const { Items, Values } = await this.job('/deviceGetBufferReading', { ...ids, BufferId: 1 });
    if (!Array.isArray(Items) || !Array.isArray(Values) || Items.length !== Values.length) {
      throw new Error('Incomplete device reading');
    }
    return new Map(Items.map((offset, index) => [offset, Values[index]]));
  }

  async write(ids, { offset, mask, raw }) {
    const result = await this.job('/deviceRequestWriting', {
      ...ids, Protocol: 'RWMSmaster', BitData: [8], Endianess: ['L'],
      Items: [offset], Masks: [mask], Values: [raw],
    });
    if (result?.Cmd == null) throw new Error('Missing write acknowledgement');
  }
}
