# Homebridge for Agua IOT and Total Control 3.0

Control one La Nordica-Extraflame pellet stove from Apple Home through its Total Control 3.0 account. The accessory exposes room temperature, target temperature, and Heat/Off. The plugin uses the Agua cloud and needs internet access.

I built this plugin because I wanted to control my own Extraflame Angelica from Apple Home. I maintain it for my own setup and can’t promise support, fixes, or compatibility with other stoves. You’re welcome to fork it, adapt it, and use it under the [MIT license](LICENSE).

This private preview targets the Angelica. Homebridge loading and the protocol tests have been verified. Compatibility with a physical Angelica still needs confirmation. Total Control 1.x and 2.0 use a different platform.

## Install the private preview

Use Homebridge 2.5.1 or a later 2.x version on Node 22.12 or newer in the 22.x line, 24.x, or 26.x. On the bridge host, clone this private repository using your GitHub account. From the checkout, run:

```sh
npm pack
npm install -g ./homebridge-extraflame-0.1.0.tgz
```

Use the same npm installation prefix as Homebridge. A container installation must have the package installed inside the container. This package has no runtime dependencies or build step.

1. Open Homebridge UI and locate the **storage path** in the system information. As the account that runs Homebridge, create a file named `extraflame-credentials.json` in that directory. On Linux or macOS, set `umask 077` before creating the file and run `chmod 600 extraflame-credentials.json` in that directory. Enter the following fields using a local editor:

   ```json
   {
     "email": "your Total Control email",
     "password": "your Total Control password"
   }
   ```

2. In the plugin settings, enter the exact stove name shown in Total Control 3.0. Alternatively, add this entry to the Homebridge `accessories` array:

   ```json
   {
     "accessory": "Extraflame",
     "name": "Pellet Stove",
     "stoveName": "Living Room",
     "pollSeconds": 300
   }
   ```

3. Restart Homebridge. Open the thermostat on the paired bridge in Apple Home and compare the room temperature, target and mode with Total Control. For a first control check, use the stove during normal attended operation. Change the target by one supported step, wait for both apps to agree, then restore it. Heat and Off request the stove's normal startup and shutdown sequences.

## Requests and credentials

HomeKit reads the last completed stove reading. Opening Home never starts a cloud request. The default interval is five minutes after a completed poll. The minimum is two minutes. Each read or write job receives up to four status checks. Failed polls back off up to one hour. The client honors longer server cooldowns.

The plugin selects one uniquely named stove and loads its register map. It derives command addresses, power codes, and temperature limits from that map. Unknown states, failed readings and unsupported encodings make the affected operation unavailable. During a write or poll, a conflicting write can return a communication error. The plugin skips unchanged settings, allows one write per 30 seconds, and reads the stove again after a command. If a write times out, check Total Control before sending another command.

Credentials stay in the protected file. Tokens stay in memory. The plugin stores a random client ID in the Homebridge storage directory and sends requests only to the fixed HTTPS Extraflame Agua endpoint. Redirects are disabled. Keep Homebridge storage and backups private. Restart Homebridge after changing credentials.

## Development

Run `npm ci --ignore-scripts` and `npm test`. The tests exercise the cloud contract with synthetic replies and invoke real HAP characteristic handlers. To check plugin loading with a separate test configuration, run:

```sh
npx --no-install homebridge -T -Q --strict-plugin-resolution -P . -U /path/to/test-storage
```

The test storage directory needs a Homebridge config containing the accessory entry above. With no credential file, Homebridge should register the accessory, start, and log a single stove-unavailable warning. That check exercises startup without contacting the stove.

## Credits

The [Micronova Agua IOT integration for Home Assistant](https://github.com/vincentwolsink/home_assistant_micronova_agua_iot) and the [Hubcasale fork](https://github.com/hubcasale/home_assistant_micronova_agua_iot_hubcasale/tree/e84cfceeecbb4ee48b196e5c3dc645902983c58e) document the Total Control profile, job lifecycle and register conventions. The earlier [Homebridge Micronova Agua IOT Stove plugin](https://github.com/securechicken/homebridge-micronova-agua-iot-stove) established the HomeKit use case. This repository contains an independent implementation under the [MIT license](LICENSE).

Homebridge publishes its [plugin template](https://github.com/homebridge/homebridge-plugin-template) and [release history](https://github.com/homebridge/homebridge/releases).
