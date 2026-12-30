////////////////////////////////////////////////////////////////////////////////
//
// AwayMode - Homebridge plugin that provides triggers to turn on and turn off
//            lights to simulate occupancy. We provide the triggers, you provide
//            the lights.
//
// A simulated switch is created that controls whether "away mode" is active.
// When the switch is on, away mode is active. When the switch is off, away mode
// is inactive. A set of simulated sensors detect "activity". When activity
// (motion) is detected, turn the light on. When activity (motion) is not
// detected, turn the light off. The behavior of each sensor is random: a sensor
// is off for a period of time, turns on for a period of time, then repeats.
// When the switch is turned on, the sensors are activiated to start their
// off/on behavior. When the switch is turned off, the sensors are deactived
// and turned off.
//
// Config - (defaults in parenthesis)
//
// name - The name of the switch. ("Away Mode")
// sensorNames - Array of names for each sensor to be created. (["Trigger 1"])
// sensors - Array of per-sensor information.
// minOffTime - Minimum off time (seconds). (300)
// maxOffTime - Maximum off time (seconds). (1800)
// minOnTime - Minimum on time (seconds). (1800)
// maxOnTime - Maximum off time (seconds). (3600)
// startTime - Time at which triggers should start to fire (hh:mm|sunrise|sunset). (00:00)
// endTime - Time at which triggers should stop firing (hh:mm|sunrise|sunset). (23:59)
// activeTimes - Array of start/end times (see startTime/endTime)
// testSwitch - Add a switch that turns all sensors on for a minute. (true)
// location - lat/long location to compute sunrise/sunset from ({lat: x, long: y}). ({lat: 0, long: 0})
// offset - Offset information for sunrise/sunset ({sunrise: mins, sunset: mins}). ({sunrise: 0, sunset: 0})
//
// User location can be found with:
//     https://www.gps-coordinates.net/
//
////////////////////////////////////////////////////////////////////////////////

const storage = require('node-persist');
const SunCalc = require('suncalc');
var padStart = require('string.prototype.padstart');

var Homebridge, Service, Characteristic;

module.exports = function(homebridge) {
    Homebridge = homebridge;
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;

    homebridge.registerAccessory("homebridge-away-mode", "AwayMode", AwayMode);
}

class AwayMode {

    //
    // Constructor. Create control switch and sensors.
    //
    constructor(log, config) {
        // Shim padStart if it is unavailable (early versions of node)
        if (!String.prototype.padStart) {
            padStart.shim();
        }

        this.log = log;
        this.name = config["name"] || "Away Mode";
        this.sensorNames = config["sensorNames"] || ["Trigger 1"];
        this.sensors = config["sensors"] || [];

        // Time in seconds
        this.minOffTime = config["minOffTime"] || 300;  // 5 min (secs)
        this.maxOffTime = config["maxOffTime"] || 1800; // 30 min (secs)
        this.minOnTime = config["minOnTime"] || 1800;   // 30 min (secs)
        this.maxOnTime = config["maxOnTime"] || 3600;   // 60 min (secs)

        this.startTime = config["startTime"] || "00:00"; // hh:mm|sunrise|sunset
        this.endTime = config["endTime"] || "23:59";     // hh:mm|sunrise|sunset
        this.activeTimes = this.hasPeriods(config["activeTimes"]) ? config["activeTimes"] :
            [{start:this.startTime, end:this.endTime}];

        // https://google-developers.appspot.com/maps/documentation/utils/geocoder/
        this.location = config["location"] || {lat:0, long:0};
        this.offset = config["offset"] || {sunrise:0, sunset:0}; // 0 min (mins)

        this.maxOnSensors = config["maxOnSensors"] || 0; // No max

        // Multiplier to get to timer values (in milliseconds)
        this.multiplier = 1000;

        // Sensor changes waiting to be reported, see reportMotion
        this.reportQueue = [];

        this.isSwitchOn = false;
        this.run = 0; // changes every time the switch is turned on or off

        // Create switch to turn on/off away mode
        this.serviceSwitch = new Service.Switch(this.name);
        this.log("Switch: " + this.name);

        this.serviceSwitch
        .getCharacteristic(Characteristic.On)
        .on('get', function(callback) {
            callback(null, this.isSwitchOn);
        }.bind(this))
        .on('set', this.setOn.bind(this));

        // Create switch that turns every sensor on for a short time, to try out
        // the automations that react to the sensors
        this.isTestOn = false;
        if (config["testSwitch"] !== false) {
            let testName = this.name + " Test";
            this.serviceTest = new Service.Switch(testName, "test");
            this.serviceTest.addOptionalCharacteristic(Characteristic.ConfiguredName);
            this.serviceTest.setCharacteristic(Characteristic.ConfiguredName, testName);
            this.serviceTest
            .getCharacteristic(Characteristic.On)
            .on('get', function(callback) {
                callback(null, this.isTestOn);
            }.bind(this))
            .on('set', this.setTestOn.bind(this));
        }

        // Check for sensors. If they don't exist, we
        // will create them here. For backwards compatibility.
        if (this.sensors.length === 0) {
            for (let x = 0; x < this.sensorNames.length; x++) {
                this.sensors[x] = {
                    name: this.sensorNames[x]
                }
            }
        }

        // Create motion sensors that will fire randomly
        this.serviceMotions = [];
        this.serviceStates = [];

        for (let x = 1; x <= this.sensors.length; x++) {
            let sensor = this.sensors[x-1];
            sensor.id = x - 1;

            let serviceMotion = new Service.MotionSensor(sensor.name, x);

            // ConfiguredName characteristic ensure that the configured name
            // is exposed to HomeKit. This corrects a change in HomeKit that
            // prevented the configured name from appearing properly.
            serviceMotion.addOptionalCharacteristic(Characteristic.ConfiguredName);
            serviceMotion.setCharacteristic(Characteristic.ConfiguredName, sensor.name);

            this.sensorLogDebug(sensor, "Configuring motion sensor");

            let serviceState = { "motionDetected": false, "reported": false };

            serviceMotion.getCharacteristic(Characteristic.MotionDetected)
            .on('get', function(callback) {
                callback(null, serviceState.reported);
            }.bind(this));

            this.serviceMotions.push(serviceMotion);
            this.serviceStates.push(serviceState);

            // populate sensor defaults if necessary
            sensor.minOffTime = sensor.minOffTime || this.minOffTime;
            sensor.maxOffTime = sensor.maxOffTime || this.maxOffTime;
            sensor.minOnTime = sensor.minOnTime || this.minOnTime;
            sensor.maxOnTime = sensor.maxOnTime || this.maxOnTime;
            sensor.offset = sensor.offset || this.offset;

            // summarise timer for each sensor (rather than dumping whole JSON object)
            this.sensorLog(sensor, "Timer On: " + sensor.minOnTime + "-" + sensor.maxOnTime +
		"s, Off: " + sensor.minOffTime + "-" + sensor.maxOffTime + "s");

            // populate active times if necessary. The config UI saves an empty
            // list when nothing was entered, so that counts as "not set".
            // Each sensor gets its own copy because activations are counted in it.
            let periods = this.hasPeriods(sensor.activeTimesForSensor) ? sensor.activeTimesForSensor : this.activeTimes;
            sensor.activeTimesForSensor = periods.filter(this.isPeriod).map(period => Object.assign({}, period));
            sensor.activeSeconds = new Array(sensor.activeTimesForSensor.length);

            // This call computes side-effects - activeSeconds
            this.computeStartEndTimesForSensor(x-1);
        }

        this.log.debug(`Sensors: ${JSON.stringify(this.sensors)}`);

        // Restore previous state as necessary
        setTimeout(this.restore.bind(this));
    }

    async restore() {
        // initialize local storage
        let active;
        try {
            await storage.init({dir: Homebridge.user.persistPath(), forgiveParseErrors: true});

            // retrieve previous state - main switch
            active = await storage.getItem('active');
        } catch (err) {
            this.log.error("Could not read the saved state, starting with away mode off: " + err.message);
        }

        // main switch previously on
        if (active === 'true') {
            this.log('Restore switch state to on');
            this.serviceSwitch.updateCharacteristic(Characteristic.On, true);
            // set the restore flag on sensors so we check them on first activation
            for (let i=0; i<this.sensors.length; i++) {
                this.sensors[i].restore = true;
            }
            this.setOn(true, undefined);
        }
    }

    //
    // Save a value. A failure is logged, but must never stop away mode.
    //
    async save(key, value) {
        try {
            await storage.setItem(key, value);
        } catch (err) {
            this.log.error("Could not save the state of '" + key + "': " + err.message);
        }
    }

    //
    // True if the given list contains at least one period. The config UI can
    // save a period without a start and an end, which does not count.
    //
    hasPeriods(periods) {
        return Array.isArray(periods) && periods.some(this.isPeriod);
    }

    isPeriod(period) {
        return Boolean(period && (period.start || period.end));
    }

    //
    // Convert seconds to "hh:mm:ss" for display
    //
    secondsToHourMinSec(timeInSeconds) {
        let r = 0;

        // hours
        let hours = Math.floor(timeInSeconds / 3600);

        // minutes
        r = timeInSeconds % 3600
        let mins = Math.floor(r / 60);

        // seconds
        r = r % 60;

        return '' + hours.toString().padStart(2, '0') + ':' +
               mins.toString().padStart(2, '0') + ':' +
               r.toString().padStart(2, '0');
    }

    //
    // Log sensor information.
    //
    sensorLog(sensor, message) {
        this.log(sensor.name + " (" + sensor.id + "): " + message);
    }

    //
    // More verbose sensor logging when using homebridge debug mode -D
    //
    sensorLogDebug(sensor, message) {
        this.log.debug(sensor.name + " (" + sensor.id + "): " +message);
    }

    //
    // Compute the seconds from midnight for the given
    // time specification. Time is either 'h:mm', 'hh:mm', 'sunrise', or
    // 'sunset'. 'sc' contains sunrise/sunset info. 'offset' only applies to
    // sunrise/sunset calculations. 'seconds' is undefined if there is no such
    // time: it is not readable, or the sun does not rise or set today.
    //
    computeSecondsFromMidnight(sc, time, offset) {
      const spec = String(time).trim().toLowerCase();

      if (spec === 'sunrise' || spec === 'sunset') {
          let t = sc[spec];
          if (!t || isNaN(t.getTime())) {
              return { seconds: undefined, dynamic: true };
          }
          let o = (Number(offset[spec]) || 0) * 60; // to seconds
          let seconds = (t.getHours() * 3600) + (t.getMinutes() * 60) + t.getSeconds() + o;
          return { seconds: (seconds + 86400) % 86400, dynamic: true };
      }

      let match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(spec);
      let seconds = match ? match[1] * 3600 + match[2] * 60 + (match[3] | 0) : undefined;
      if (match && (match[2] > 59 || match[3] > 59 || seconds > 86400)) {
          seconds = undefined;
      }

      return { seconds: seconds, dynamic: false };
    }

    //
    // Compute start and end times. If dynamic values present (sunrise | sunset),
    // this method will be called at midnight every day.
    //
    // *** Side effects ***
    // Sets the values for sensor.activeSeconds
    //
    computeStartEndTimesForSensor(id) {
        const sensor = this.sensors[id];
        let dynamic = false;

        // Use noon so that the result is always for the current local day
        let noon = new Date();
        noon.setHours(12, 0, 0, 0);
        let times = SunCalc.getTimes(noon, this.location.lat, this.location.long);

        // Examine each of the defined ranges
        for (let i=0; i<sensor.activeTimesForSensor.length; i++) {
            // A missing start or end means the start or end of the day
            let start = sensor.activeTimesForSensor[i].start || "00:00";
            let end = sensor.activeTimesForSensor[i].end || "23:59";
            let startInfo = this.computeSecondsFromMidnight(times, start, sensor.offset);
            let endInfo = this.computeSecondsFromMidnight(times, end, sensor.offset);
            dynamic = dynamic || startInfo.dynamic || endInfo.dynamic;

            // Comparisons with undefined are false, so such a period is never active
            if (startInfo.seconds === undefined || endInfo.seconds === undefined) {
                sensor.activeSeconds[i] = {start: undefined, end: undefined};
                this.log.warn(sensor.name + " (" + sensor.id + "): Active range " + i + " (" + start + " - " + end +
                    ") is ignored: use hh:mm, sunrise or sunset. Sunrise and sunset may not occur every day at this location.");
                continue;
            }

            sensor.activeSeconds[i] = {start: startInfo.seconds, end: endInfo.seconds};

            this.sensorLog(sensor,
                "Active range " + i + " Start: " + this.secondsToHourMinSec(sensor.activeSeconds[i].start) +
                " End: " + this.secondsToHourMinSec(sensor.activeSeconds[i].end)
            );
        }

        // Set a timer to expire at midnight so we can recalculate the
        // values of sunrise & sunset (if needed)
        if (dynamic) {
            let today = new Date();
            let tommorow = new Date(today.getFullYear(),today.getMonth(),today.getDate()+1);
            let timeToMidnight = (tommorow-today)+5000; // +5sec to push it past
            this.sensorLogDebug(sensor, "Recompute in: " + timeToMidnight/1000);
            let timer = setTimeout(function() {
                this.computeStartEndTimesForSensor(id);
            }.bind(this), timeToMidnight);
        }
    }

    //
    // Representation of current time in seconds.
    //
    currentSeconds() {
        let now = new Date();
        return (now.getHours() * 3600) + (now.getMinutes() * 60) + now.getSeconds();
    }

    //
    // Identify one occurrence of a period by its index and the day on which it
    // started, so that activations are counted afresh every day.
    //
    periodKey(i, activeInterval, currentSeconds) {
        let day = new Date();
        if (activeInterval.start > activeInterval.end && currentSeconds < activeInterval.end) {
            day.setDate(day.getDate() - 1); // started before midnight
        }
        return i + " " + day.toDateString();
    }

    //
    // Return a count of the number of sensors currently on.
    //
    countOfOnSensors() {
        let count = 0;

        for (let id = 0; id < this.sensors.length; id++) {
            if (this.serviceStates[id].motionDetected) {
                count++;
            }
        }

        return count;
    }

    //
    // Return true if the sensor should be turned on. I.e., now falls
    // within the startSeconds / endSeconds range.
    //
    sensorOnTime(sensor) {
        let currentSeconds = this.currentSeconds();

        let turnOn = false;
        let inPeriod = false;

        // Examine each of the defined ranges
        for (let i=0; i<sensor.activeSeconds.length && turnOn == false; i++) {
            let activeInterval = sensor.activeSeconds[i];

            this.sensorLogDebug(sensor,
                "Active range " + i + " [" + this.secondsToHourMinSec(activeInterval.start) + " - " +
                this.secondsToHourMinSec(activeInterval.end) + "] --> " + this.secondsToHourMinSec(currentSeconds)
            );

            // start / end w/in same day, e.g. 08:00 - 20:00
            if (activeInterval.start <= activeInterval.end) {
                turnOn = (activeInterval.start < currentSeconds) && (currentSeconds < activeInterval.end);
            }

            // start / end span days, e.g. 20:00 - 08:00
            else {
                turnOn = (activeInterval.start < currentSeconds) || (currentSeconds < activeInterval.end);
            }

            // may turn on during this period, evaluate for maximum activiations
            if (turnOn) {
                inPeriod = true;
                sensor.activePeriod = i;

                // active period has changed, start counting activations
                let key = this.periodKey(i, activeInterval, currentSeconds);
                if (sensor.activePeriodKey !== key) {
                    sensor.activeTimesForSensor[i].activationCount = 0;
                    sensor.activePeriodKey = key;
                }

                // same active period, check for maximum activations (if specified),
                // if max activations has been reached, then don't turn it on,
                // but we stay in the same period
                else if (sensor.activeTimesForSensor[i].maxActivations &&
                         sensor.activeTimesForSensor[i].activationCount >= sensor.activeTimesForSensor[i].maxActivations) {
                    this.sensorLog(sensor, `Max activations: ${sensor.activeTimesForSensor[i].maxActivations}`);
                    turnOn = false;
                    break;
                }

                // check to see if we have reached the maximum number of on sensors
                if (this.maxOnSensors && (this.countOfOnSensors() >= this.maxOnSensors)) {
                    this.sensorLog(sensor, `Max on sensors: ${this.maxOnSensors}`);
                    turnOn = false;
                    break;
                }
            }
        }

        if (!inPeriod) {
            delete sensor.activePeriod;
            delete sensor.activePeriodKey;
        }

        return turnOn;
    }

    //
    // Turn sensor on after a random amount of off time.
    //
    startOnTimer(id) {
        const serviceMotion = this.serviceMotions[id];
        const serviceState = this.serviceStates[id];
        const sensor = this.sensors[id];

        let time = parseInt(Math.floor(Math.random() * (sensor.maxOffTime - sensor.minOffTime + 1) + sensor.minOffTime));
        let currentSeconds = this.currentSeconds();
        this.sensorLogDebug(sensor, "Starting on timer, delay: " + time +
                 " [" + this.secondsToHourMinSec(currentSeconds + time) + "]");

        serviceState.timeout = setTimeout(function() {
            // Only turn on sensors during allowed times
            if (this.sensorOnTime(sensor)) {
                this.sensorLogDebug(sensor, "Turning motion on");
                this.setSensorOn(id, true);
                sensor.activeTimesForSensor[sensor.activePeriod].activationCount++;
                this.startOffTimer(id);
            }

            // Not allowed right now. Try again after another off time, instead of
            // also waiting for an on time, which can be longer than the period.
            else {
                this.startOnTimer(id);
            }
        }.bind(this), time*this.multiplier);
    }

    //
    // Time (in seconds) until end of active interval. 0 if not in
    // an active interval.
    //
    timeUntilEndOfInterval(sensor) {
        let currentSeconds = this.currentSeconds();
        let time = 0;

        let activeInterval = sensor.activeSeconds[sensor.activePeriod];

        // start / end w/in same day, e.g. 08:00 - 20:00
        if (activeInterval.start <= activeInterval.end) {
            if ((activeInterval.start < currentSeconds) && (currentSeconds < activeInterval.end)) {
                time = activeInterval.end - currentSeconds;
            }
        }

        // start / end span days, e.g. 20:00 - 08:00
        else {
            if ((activeInterval.start < currentSeconds) || (currentSeconds < activeInterval.end)) {
                const secondsPerDay = 86400;

                // before midnight --> seconds remaining in current day + seconds in next day
                if (activeInterval.start < currentSeconds) {
                    time = (secondsPerDay - currentSeconds) + activeInterval.end;
                }

                // after midnight --> seconds remaining in current day
                else {
                    time = activeInterval.end - currentSeconds;
                }
            }
        }

        return time;
    }

    //
    // Compute the off time at which to turn the given sensor off.
    //
    computeOffTime(sensor) {
        let time = parseInt(Math.floor(Math.random() * (sensor.maxOnTime - sensor.minOnTime + 1) + sensor.minOnTime));

        // check for a hard off time and adjust as needed
        if ((typeof sensor.activePeriod !== 'undefined') && sensor.activeTimesForSensor[sensor.activePeriod].absolute) {
            let maxTime = this.timeUntilEndOfInterval(sensor);
            if (time > maxTime) {
                time = maxTime;
            }
        }

        return time;
    }

    //
    // Turn sensor off after a random amount of on time.
    //
    startOffTimer(id) {
        const serviceMotion = this.serviceMotions[id];
        const serviceState = this.serviceStates[id];
        const sensor = this.sensors[id];

        let time = this.computeOffTime(sensor);
        let currentSeconds = this.currentSeconds();
        this.sensorLogDebug(sensor,
            "Starting off timer, delay: " + time + " [" + this.secondsToHourMinSec(currentSeconds + time) + "]"
        );
        if (serviceState.motionDetected) {	// seems more compact and intuitive to log like this
            this.sensorLog(sensor,"Motion on for " + time + "s until [" + this.secondsToHourMinSec(currentSeconds + time) + "]");
        }
        serviceState.timeout = setTimeout(function() {
            this.sensorLogDebug(sensor, "Turning motion off");
            this.setSensorOn(id, false);

            this.startOnTimer(id);
        }.bind(this), time*this.multiplier);
    }

    //
    // Initialize the sensor.
    //
    async startSensor(id) {
        let sensor = this.sensors[id];
        this.sensorLog(sensor, "Starting sensor");

        // restore flag set for this sensor - check it - start up only
        if (this.sensors[id].restore) {
            // we only do this once
            delete sensor.restore;

            let run = this.run;
            let isOn;
            try {
                isOn = await storage.getItem(sensor.name);
            } catch (err) {
                this.log.error("Could not read the saved state of '" + sensor.name + "': " + err.message);
            }

            // the switch was used while we were reading
            if (run !== this.run) {
                return;
            }

            // On when we quit and still can be on
            if (isOn === 'true' && this.sensorOnTime(sensor)) {
                this.sensorLog(sensor, "Restore sensor to on");

                // restore sensor to motion detected
                this.sensorLog(sensor, "Turning motion on");
                this.setSensorOn(id, true);
                sensor.activeTimesForSensor[sensor.activePeriod].activationCount++;

                // start 'off' timer
                this.startOffTimer(id);
            }

            // On when we quit, but shouldn't be on now
            // Note: We trigger it on first, then turn it off,
            //       otherwise the off won't be sent out because
            //       the homebridge/hap (?) framework thinks it's off.
            else if (isOn === 'true') {
                this.sensorLog(sensor, "Turning motion off");

                // turn it on first
                this.setSensorOn(id, true);

                // then turn it off after delay and start on timer
                this.serviceStates[id].timeout = setTimeout(function(idx, on) {
                    this.setSensorOn(idx, on);
                    this.startOnTimer(idx);
                }.bind(this), 15000, id, false);
            }

            // Off when we quit - delay before turning on
            else {
                this.startOnTimer(id);
            }
        }

        // standard start for sensor - delay before turning on
        else {
            this.startOnTimer(id);
        }
    }

    //
    // Shut down the sensor. Clear timeouts. Turn if off.
    //
    stopSensor(id) {
        let sensor = this.sensors[id];

        this.sensorLog(sensor, "Stopping sensor");

        const serviceState = this.serviceStates[id];
        const motionDetected = serviceState.motionDetected;
        const timeout = serviceState.timeout;

        // Timeout currently set, cancel
        if (timeout) {
            this.sensorLogDebug(sensor, "Stopping timer");
            clearTimeout(timeout);
            delete serviceState.timeout;
        }

        // Sensor is currently on, turn it off
        if (motionDetected) {
            this.sensorLogDebug(sensor, "Turning motion off");
            this.setSensorOn(id, false);
        }

        // Reset the active period
        delete sensor.activePeriod;
        delete sensor.activePeriodKey;
    }

    //
    // Report a sensor change, at most one every half second. Homebridge sends
    // every motion change as a message of its own, and some clients (older
    // versions of the Homebridge UI, for example) only read the first one when
    // several arrive together.
    //
    reportMotion(id, on) {
        this.reportQueue.push({ id: id, on: on });
        if (!this.reportTimeout) {
            this.reportNextMotion();
        }
    }

    reportNextMotion() {
        let next = this.reportQueue.shift();
        if (!next) {
            delete this.reportTimeout;
            return;
        }

        this.serviceStates[next.id].reported = next.on;
        this.serviceMotions[next.id].updateCharacteristic(Characteristic.MotionDetected, next.on);
        this.reportTimeout = setTimeout(this.reportNextMotion.bind(this), 500);
    }

    //
    // Activate or deactivate a sensor.
    //
    async setSensorOn(id, on) {
        this.reportMotion(id, on);
        this.serviceStates[id].motionDetected = on;
        await this.save(this.sensors[id].name, on ? 'true' : 'false');
    }

    //
    // Turn switch on or off.
    //
    async setOn(on, callback) {

        // Turn away mode on, currently off
        if (on && !this.isSwitchOn) {
            this.log("Switch turned on");

            //Turn on the switch
            this.isSwitchOn = true;
            this.run++;

            // Turn on the sensors. During a test, they start when it ends.
            for (let x = 0; x < this.sensors.length && !this.isTestOn; x++) {
                this.startSensor(x);
            }
        }

        // Turn away mode off, currently on
        else if (!on && this.isSwitchOn) {
            this.log("Switch turned off");

            // Turn off the switch
            this.isSwitchOn = false;
            this.run++;

            // Turn off the sensors
            for (let x = 0; x < this.sensors.length && !this.isTestOn; x++) {
                this.stopSensor(x);
            }
        }

        // Answer HomeKit first, saving must not delay or break the switch
        callback && callback();

        // Store the new state
        await this.save('active', on ? 'true' : 'false');
    }

    //
    // Start or stop a test. All sensors turn on together for a minute, whatever
    // the active times and limits are, and whether or not away mode is on.
    //
    setTestOn(on, callback) {
        callback && callback();

        if (on && !this.isTestOn) {
            this.log("Test started");
            this.isTestOn = true;
            this.run++;

            // A sensor that is already on must turn off first, otherwise
            // nothing changes and its automation does not run
            let delay = this.countOfOnSensors() > 0 ? 5 : 0;
            for (let x = 0; x < this.sensors.length; x++) {
                this.stopSensor(x);
            }

            this.testTimeout = setTimeout(function() {
                this.log("Test: motion on for 60s on all sensors");
                this.setTestMotion(true);
                this.testTimeout = setTimeout(this.endTest.bind(this), 60*this.multiplier);
            }.bind(this), delay*this.multiplier);
        }

        else if (!on && this.isTestOn) {
            this.endTest();
        }
    }

    //
    // End the test and return to what away mode was doing.
    //
    endTest() {
        clearTimeout(this.testTimeout);
        delete this.testTimeout;

        this.setTestMotion(false);
        this.isTestOn = false;
        this.serviceTest.updateCharacteristic(Characteristic.On, false);
        this.log("Test ended");

        if (this.isSwitchOn) {
            for (let x = 0; x < this.sensors.length; x++) {
                this.startSensor(x);
            }
        }
    }

    //
    // Set all sensors for a test. This is not saved, so that a restart during a
    // test does not turn the sensors on again.
    //
    setTestMotion(on) {
        for (let x = 0; x < this.sensors.length; x++) {
            this.reportMotion(x, on);
            this.serviceStates[x].motionDetected = on;
        }
    }

    //
    // Share services that have been created.
    //
    getServices() {
        let services = [this.serviceSwitch, ...this.serviceMotions];
        if (this.serviceTest) {
            services.push(this.serviceTest);
        }
        return services;
    }
}
