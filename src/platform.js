'use strict';

const { Account } = require('./account');
const { PurifierAccessory } = require('./accessory');
const C = require('./constants');

class PhilipsAirPlusPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map(); // homebridge uuid -> PlatformAccessory
    this.handlers = new Map();

    const devices = Array.isArray(this.config.devices) ? this.config.devices.filter(Boolean) : [];
    // Devices with an IP address are controlled locally (CoAP), the others through the cloud.
    this.localDevices = devices.filter((d) => d.host && String(d.host).trim());
    this.cloudConfigured = devices.filter((d) => d.uuid && !(d.host && String(d.host).trim()));

    if (!this.config.refreshToken && !this.localDevices.length) {
      this.log.error('Not logged in: open the plugin settings in Homebridge UI and log in with your Philips account email.');
      return;
    }

    api.on('didFinishLaunching', () => {
      this.discover().catch((e) => this.log.error(`Startup failed: ${e.stack || e.message}`));
    });
    api.on('shutdown', () => {
      for (const h of this.handlers.values()) h.stop();
    });

    if (!this.config.refreshToken) {
      this.log.info('No Philips login: only the purifiers with an IP address are added');
      return;
    }

    this.account = new Account({
      refreshToken: this.config.refreshToken,
      clientId: this.config.clientId,
      userId: this.config.userId,
      storageDir: api.user.storagePath(),
      log,
    });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  /**
   * Persist context changes. Only for accessories Homebridge already knows:
   * updating one that is not registered yet adds it to Homebridge's cache,
   * and the registration that follows is then rejected as a duplicate
   * (Homebridge 2.x), leaving the accessory out of HomeKit.
   */
  updateAccessory(accessory) {
    if (!this.cached.has(accessory.UUID)) return;
    this.api.updatePlatformAccessories([accessory]);
  }

  async discover() {
    const configured = this.cloudConfigured;
    let cloudDevices = null;
    if (this.account) {
      try {
        cloudDevices = await this.account.listDevices();
        this.log.info(`Philips account has ${cloudDevices.length} device(s): ${cloudDevices.map((d) => `${d.name} [${d.model || '?'}]`).join(', ') || '-'}`);
      } catch (e) {
        this.log.warn(`Could not list devices from the cloud (${e.message}); using configured/cached devices`);
        if (/HTTP 403/.test(e.message)) {
          this.log.warn('The Philips cloud refused this account. Please run the login from a terminal to see every step and report the output: cd /var/lib/homebridge && npx philips-airplus-login <your Philips email>');
        }
      }
    }

    // Desired set: configured devices (if any), else everything in the account.
    let wanted;
    if (configured.length) {
      wanted = configured.map((c) => {
        const found = cloudDevices && cloudDevices.find((d) => strip(d.uuid) === strip(c.uuid));
        return { uuid: strip(c.uuid), name: c.name || (found && found.name) || `Air+ ${strip(c.uuid).slice(0, 8)}`, model: c.model || (found && found.model) };
      });
    } else if (cloudDevices) {
      wanted = cloudDevices.map((d) => ({ uuid: strip(d.uuid), name: d.name, model: d.model }));
    } else if (this.account) {
      wanted = [...this.cached.values()].filter((a) => !a.context.host).map((a) => ({ uuid: a.context.uuid, name: a.displayName, model: a.context.model }));
    } else {
      wanted = [];
    }
    for (const d of this.localDevices) {
      const host = String(d.host).trim();
      wanted.push({ uuid: `local-${host}`, name: d.name || `Philips ${host}`, model: d.model || 'AC4236', local: { host, port: Number(d.port) || undefined, model: d.model || 'AC4236' } });
    }

    const keep = new Set();
    for (const dev of wanted) {
      // homekitIdentity: changing it gives the accessory a brand-new HomeKit
      // identity, for when the Home app has a stuck record of the old one.
      const identity = String(this.config.homekitIdentity || '').trim();
      const hbUuid = this.api.hap.uuid.generate(`${C.PLATFORM_NAME}:${dev.uuid}${identity ? `:${identity}` : ''}`);
      keep.add(hbUuid);
      let acc = this.cached.get(hbUuid);
      const isNew = !acc;
      if (isNew) {
        acc = new this.api.platformAccessory(dev.name, hbUuid, this.api.hap.Categories.AIR_PURIFIER);
        acc.context.uuid = dev.uuid;
        if (dev.model) acc.context.model = dev.model;
      }
      if (dev.local) {
        acc.context.host = dev.local.host;
        acc.context.model = dev.model;
      } else if (!acc.context.model && dev.model) {
        acc.context.model = dev.model;
      }
      const handler = new PurifierAccessory(this, acc, { account: this.account, local: dev.local });
      this.handlers.set(hbUuid, handler);
      if (isNew) {
        // Announce a new accessory to HomeKit only once all its services exist:
        // the Home app records names and links when it first sees an accessory,
        // and services added to an already published accessory may show unlabelled.
        const register = () => {
          this.log.info(`Adding ${dev.name}`);
          this.api.registerPlatformAccessories(C.PLUGIN_NAME, C.PLATFORM_NAME, [acc]);
          this.cached.set(acc.UUID, acc);
        };
        if (handler.model) register();
        else handler.onModelReady = register;
      }
      handler.conn.on('authExpired', () => this._authExpired());
      handler.start();
    }

    // Only prune when we actually know the full list.
    if (configured.length || cloudDevices || !this.account) {
      const stale = [...this.cached.entries()].filter(([u]) => !keep.has(u)).map(([, a]) => a);
      if (stale.length) {
        this.log.info(`Removing ${stale.map((a) => a.displayName).join(', ')}`);
        this.api.unregisterPlatformAccessories(C.PLUGIN_NAME, C.PLATFORM_NAME, stale);
        for (const a of stale) this.cached.delete(a.UUID);
      }
    }
  }

  _authExpired() {
    if (this._authWarned) return;
    this._authWarned = true;
    this.log.error('Philips login expired. Open the plugin settings, log in again with your email and restart Homebridge.');
  }
}

function strip(u) {
  return String(u).startsWith('da-') ? String(u).slice(3) : String(u);
}

module.exports = { PhilipsAirPlusPlatform };
