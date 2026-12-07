/**
 * AdlMidiCore - Low-level platform-agnostic synthesis interface
 *
 * Provides direct access to libADLMIDI WASM for use cases that don't need
 * WebAudio/AudioWorklet integration (e.g., Node.js batch rendering,
 * custom audio backends, game engines).
 *
 * @module core
 */

import {
    SIZEOF_ADL_INSTRUMENT,
    SIZEOF_ADL_BANK_ID,
    SIZEOF_ADL_BANK,
    decodeInstrument,
    encodeInstrument,
} from './utils/struct.js';

import { Emulator, TrackOption } from './utils/constants.js';
export { Emulator, TrackOption };

/**
 * Low-level OPL3 synthesis interface.
 *
 * Unlike AdlMidi (which manages AudioWorklet), AdlMidiCore works directly
 * with the WASM module and returns raw audio samples.
 *
 * @example
 * ```javascript
 * import { AdlMidiCore } from 'libadlmidi-js/core';
 *
 * // Load with specific WASM profile
 * const synth = await AdlMidiCore.create({
 *   corePath: './node_modules/libadlmidi-js/dist/libadlmidi.nuked.core.js'
 * });
 *
 * await synth.init(44100);
 * synth.setBank(72);
 * synth.noteOn(0, 60, 100);
 *
 * // Generate audio
 * const samples = synth.generate(4096);  // Float32Array, stereo interleaved
 *
 * synth.close();
 * ```
 */
export class AdlMidiCore {
    /**
     * Create a new AdlMidiCore instance.
     *
     * @param {Object} options
     * @param {string} options.corePath - Path to the .core.js WASM loader module
     * @param {ArrayBuffer} [options.wasmBinary] - Pre-loaded WASM binary (optional)
     * @param {number} [options.defaultEmulator] - Emulator to switch to after init.
     *                            Profile wrappers use this to default to NUKED_FAST.
     * @returns {Promise<AdlMidiCore>}
     */
    static async create(options) {
        if (!options?.corePath) {
            throw new Error('AdlMidiCore.create requires corePath option');
        }

        const core = new AdlMidiCore();

        // Dynamically import the WASM loader module
        const { default: createADLMIDI } = await import(options.corePath);

        // Initialize the Emscripten module
        const moduleConfig = options.wasmBinary
            ? { wasmBinary: options.wasmBinary }
            : undefined;

        core._module = await createADLMIDI(moduleConfig);
        core._player = null;
        core._sampleRate = 44100;
        core._audioBuffer = null;
        core._audioBufferPtr = null;
        core._defaultEmulator = options.defaultEmulator;

        return core;
    }

    constructor() {
        /** @private @type {any} */
        this._module = null;
        /** @private @type {number|null} */
        this._player = null;
        /** @private @type {number} */
        this._sampleRate = 44100;
        /** @private @type {Float32Array|null} */
        this._audioBuffer = null;
        /** @private @type {number|null} */
        this._audioBufferPtr = null;
        /** @private @type {number|undefined} */
        this._defaultEmulator = undefined;

        /**
         * User enable/mute preference for each track of the currently loaded
         * song. Song-local indices; rebuilt from the new track count on every
         * loadMidi/selectSongNum so settings never carry over between songs.
         * @private
         * @type {boolean[]}
         */
        this._trackEnabled = [];

        /**
         * Number of tracks in the currently loaded song (0 before any load).
         * @private
         * @type {number}
         */
        this._trackCount = 0;

        /**
         * Index of the track currently in solo mode, or null when no solo is
         * active. Solo is a JS-side logical state: while set, every other
         * track is effectively muted and the tracks' own preferences are
         * preserved so cancelling solo restores them. Cleared on song switch.
         * @private
         * @type {number|null}
         */
        this._soloTrack = null;

        /**
         * Enable state of the 16 fixed MIDI channels (0-15). Unlike track
         * indices, MIDI channels are a global domain, so explicit channel
         * choices keep their meaning across song loads and are re-asserted
         * on the freshly opened player context. Defaults to all enabled.
         * @private
         * @type {Uint8Array}
         */
        this._channelEnabled = new Uint8Array(16).fill(1);
    }

    /**
     * Initialize the synthesizer.
     *
     * @param {number} [sampleRate=44100] - Audio sample rate
     * @returns {boolean} True if successful
     */
    init(sampleRate = 44100) {
        if (!this._module) {
            throw new Error('AdlMidiCore not initialized - use AdlMidiCore.create()');
        }

        this._sampleRate = sampleRate;
        this._player = this._module._adl_init(sampleRate);

        if (!this._player) {
            throw new Error('Failed to initialize ADL MIDI player');
        }

        if (this._defaultEmulator !== undefined) {
            this._module._adl_switchEmulator(this._player, this._defaultEmulator);
        }

        return true;
    }

    /**
     * Close the synthesizer and free resources.
     */
    close() {
        if (this._audioBufferPtr) {
            this._module._free(this._audioBufferPtr);
            this._audioBufferPtr = null;
            this._audioBuffer = null;
        }

        if (this._player) {
            this._module._adl_close(this._player);
            this._player = null;
        }
    }

    /**
     * Reset the synthesizer state (stop all notes).
     */
    reset() {
        this._ensurePlayer();
        this._module._adl_rt_resetState(this._player);
    }

    /**
     * Full reset to apply instrument/bank changes.
     */
    resetFull() {
        this._ensurePlayer();
        this._module._adl_reset(this._player);
    }

    /**
     * Panic - immediately stop all notes.
     */
    panic() {
        this._ensurePlayer();
        this._module._adl_panic(this._player);
    }

    // =========================================================================
    // Configuration
    // =========================================================================

    /**
     * Set the FM bank by index.
     *
     * @param {number} bank - Bank index (0-72+ depending on build)
     * @returns {boolean} True if successful
     */
    setBank(bank) {
        this._ensurePlayer();
        return this._module._adl_setBank(this._player, bank) === 0;
    }

    /**
     * Load a custom WOPL bank from data.
     *
     * @param {ArrayBuffer|Uint8Array} data - WOPL bank data
     * @returns {boolean} True if successful
     */
    loadBankData(data) {
        this._ensurePlayer();
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;

        const ptr = this._module._malloc(bytes.length);
        this._module.HEAPU8.set(bytes, ptr);

        const result = this._module._adl_openBankData(this._player, ptr, bytes.length);

        this._module._free(ptr);
        return result === 0;
    }

    /**
     * Get the number of available embedded banks.
     *
     * @returns {number} Number of banks
     */
    getBankCount() {
        return this._module._adl_getBanksCount();
    }

    /**
     * Get list of embedded banks with their names.
     *
     * @returns {{id: number, name: string}[]} Array of bank info objects
     */
    getEmbeddedBanks() {
        const count = this._module._adl_getBanksCount();
        const namesPtr = this._module._adl_getBankNames();
        const banks = [];

        for (let i = 0; i < count; i++) {
            const strPtr = this._module.getValue(namesPtr + i * 4, 'i32');
            const name = strPtr ? this._module.UTF8ToString(strPtr) : `Bank ${i}`;
            banks.push({ id: i, name });
        }

        return banks;
    }

    /**
     * Set the number of emulated OPL3 chips.
     *
     * @param {number} count - Number of chips (1-100)
     * @returns {boolean} True if successful
     */
    setNumChips(count) {
        this._ensurePlayer();
        return this._module._adl_setNumChips(this._player, count) === 0;
    }

    /**
     * Set the number of 4-operator channels.
     *
     * @param {number} count - Number of channels (-1 for auto)
     * @returns {boolean} True if successful
     */
    setNumFourOpChannels(count) {
        this._ensurePlayer();
        return this._module._adl_setNumFourOpsChn(this._player, count) === 0;
    }

    /**
     * Get the number of 4-operator channels.
     *
     * @returns {number} Count of channels
     */
    getNumFourOpChannels() {
        this._ensurePlayer();
        return this._module._adl_getNumFourOpsChn(this._player);
    }

    /**
     * Get the number of 4-operator channels obtained.
     *
     * @returns {number} Count of channels obtained
     */
    getNumFourOpChannelsObtained() {
        this._ensurePlayer();
        return this._module._adl_getNumFourOpsChnObtained(this._player);
    }

    /**
     * Enable/disable scaling of modulators by volume.
     *
     * @param {boolean} enabled
     */
    setScaleModulators(enabled) {
        this._ensurePlayer();
        this._module._adl_setScaleModulators(this._player, enabled ? 1 : 0);
    }

    /**
     * Enable/disable full-range brightness (0-127).
     *
     * @param {boolean} enabled
     */
    setFullRangeBrightness(enabled) {
        this._ensurePlayer();
        this._module._adl_setFullRangeBrightness(this._player, enabled ? 1 : 0);
    }

    /**
     * Enable/disable automatic arpeggio.
     *
     * @param {boolean} enabled
     */
    setAutoArpeggio(enabled) {
        this._ensurePlayer();
        this._module._adl_setAutoArpeggio(this._player, enabled ? 1 : 0);
    }

    /**
     * Get automatic arpeggio state.
     *
     * @returns {boolean}
     */
    getAutoArpeggio() {
        this._ensurePlayer();
        return this._module._adl_getAutoArpeggio(this._player) !== 0;
    }

    /**
     * Set channel allocation mode.
     *
     * @param {number} mode - Mode ID
     */
    setChannelAllocMode(mode) {
        this._ensurePlayer();
        this._module._adl_setChannelAllocMode(this._player, mode);
    }

    /**
     * Get channel allocation mode.
     *
     * @returns {number} Mode ID
     */
    getChannelAllocMode() {
        this._ensurePlayer();
        return this._module._adl_getChannelAllocMode(this._player);
    }

    /**
     * Enable/disable soft stereo panning.
     *
     * @param {boolean} enabled
     */
    setSoftPanEnabled(enabled) {
        this._ensurePlayer();
        this._module._adl_setSoftPanEnabled(this._player, enabled ? 1 : 0);
    }

    /**
     * Enable/disable deep vibrato.
     *
     * @param {boolean} enabled
     */
    setDeepVibrato(enabled) {
        this._ensurePlayer();
        this._module._adl_setHVibrato(this._player, enabled ? 1 : 0);
    }

    /**
     * Get deep vibrato state.
     *
     * @returns {boolean}
     */
    getDeepVibrato() {
        this._ensurePlayer();
        return this._module._adl_getHVibrato(this._player) !== 0;
    }

    /**
     * Enable/disable deep tremolo.
     *
     * @param {boolean} enabled
     */
    setDeepTremolo(enabled) {
        this._ensurePlayer();
        this._module._adl_setHTremolo(this._player, enabled ? 1 : 0);
    }

    /**
     * Get deep tremolo state.
     *
     * @returns {boolean}
     */
    getDeepTremolo() {
        this._ensurePlayer();
        return this._module._adl_getHTremolo(this._player) !== 0;
    }

    /**
     * Switch OPL3 emulator (if multiple are compiled in).
     *
     * @param {number} emulator - Emulator ID (0=Nuked, 2=DosBox, etc.)
     * @returns {boolean} True if successful
     */
    switchEmulator(emulator) {
        this._ensurePlayer();
        return this._module._adl_switchEmulator(this._player, emulator) === 0;
    }

    /**
     * Get the current chip emulator name.
     *
     * @returns {string} Emulator name
     */
    getEmulatorName() {
        this._ensurePlayer();
        const ptr = this._module._adl_chipEmulatorName(this._player);
        return this._module.UTF8ToString(ptr);
    }

    /**
     * Get the last global error string (static, no player needed).
     *
     * @returns {string} Error string or empty string
     */
    getErrorString() {
        const ptr = this._module._adl_errorString();
        return ptr ? this._module.UTF8ToString(ptr) : '';
    }

    /**
     * Get the last error info for this player instance.
     *
     * @returns {string} Error info string or empty string
     */
    getErrorInfo() {
        this._ensurePlayer();
        const ptr = this._module._adl_errorInfo(this._player);
        return ptr ? this._module.UTF8ToString(ptr) : '';
    }

    /**
     * Get the version string of the linked libADLMIDI library.
     *
     * @returns {string} Version string (e.g., "1.5.1")
     */
    getLibraryVersion() {
        const ptr = this._module._adl_linkedLibraryVersion();
        return this._module.UTF8ToString(ptr);
    }

    /**
     * Get the version of the linked libADLMIDI library as an object.
     *
     * @returns {{major: number, minor: number, patch: number}}
     */
    getVersion() {
        const ptr = this._module._adl_linkedVersion();
        return {
            major: this._module.getValue(ptr, 'i16'),
            minor: this._module.getValue(ptr + 2, 'i16'),
            patch: this._module.getValue(ptr + 4, 'i16')
        };
    }

    /**
     * Get the number of emulated chips.
     *
     * @returns {number}
     */
    getNumChips() {
        this._ensurePlayer();
        return this._module._adl_getNumChips(this._player);
    }

    /**
     * Get the number of emulated chips obtained.
     *
     * @returns {number}
     */
    getNumChipsObtained() {
        this._ensurePlayer();
        return this._module._adl_getNumChipsObtained(this._player);
    }

    /**
     * Get the volume range model.
     *
     * @returns {number}
     */
    getVolumeRangeModel() {
        this._ensurePlayer();
        return this._module._adl_getVolumeRangeModel(this._player);
    }

    /**
     * Set the volume range model.
     *
     * @param {number} model - Volume model type
     */
    setVolumeRangeModel(model) {
        this._ensurePlayer();
        this._module._adl_setVolumeRangeModel(this._player, model);
    }

    /**
     * Run emulator with PCM rate to reduce CPU usage.
     *
     * @param {boolean} enabled
     * @returns {boolean} True if successful
     */
    setRunAtPcmRate(enabled) {
        this._ensurePlayer();
        return this._module._adl_setRunAtPcmRate(this._player, enabled ? 1 : 0) === 0;
    }

    // =========================================================================
    // Real-time Synthesis
    // =========================================================================

    /**
     * Trigger a note on.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} note - MIDI note (0-127)
     * @param {number} velocity - Velocity (0-127)
     */
    noteOn(channel, note, velocity) {
        this._ensurePlayer();
        this._module._adl_rt_noteOn(this._player, channel, note, velocity);
    }

    /**
     * Trigger a note off.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} note - MIDI note (0-127)
     */
    noteOff(channel, note) {
        this._ensurePlayer();
        this._module._adl_rt_noteOff(this._player, channel, note);
    }

    /**
     * Send a note aftertouch message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} note - MIDI note (0-127)
     * @param {number} pressure - Aftertouch pressure (0-127)
     */
    noteAfterTouch(channel, note, pressure) {
        this._ensurePlayer();
        this._module._adl_rt_noteAfterTouch(this._player, channel, note, pressure);
    }

    /**
     * Send a channel aftertouch message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} pressure - Aftertouch pressure (0-127)
     */
    channelAfterTouch(channel, pressure) {
        this._ensurePlayer();
        this._module._adl_rt_channelAfterTouch(this._player, channel, pressure);
    }

    /**
     * Send a pitch bend message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} value - Pitch bend value (0-16383, 8192 = center)
     */
    pitchBend(channel, value) {
        this._ensurePlayer();
        this._module._adl_rt_pitchBend(this._player, channel, value);
    }

    /**
     * Send a controller change message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} controller - Controller number (0-127)
     * @param {number} value - Controller value (0-127)
     */
    controllerChange(channel, controller, value) {
        this._ensurePlayer();
        this._module._adl_rt_controllerChange(this._player, channel, controller, value);
    }

    /**
     * Send a program change message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} program - Program number (0-127)
     */
    programChange(channel, program) {
        this._ensurePlayer();
        this._module._adl_rt_patchChange(this._player, channel, program);
    }

    /**
     * Send a bank change message (16-bit).
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} bank - Bank number
     */
    bankChange(channel, bank) {
        this._ensurePlayer();
        this._module._adl_rt_bankChange(this._player, channel, bank);
    }

    /**
     * Send a bank change MSB message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} msb - Bank MSB (0-127)
     */
    bankChangeMSB(channel, msb) {
        this._ensurePlayer();
        this._module._adl_rt_bankChangeMSB(this._player, channel, msb);
    }

    /**
     * Send a bank change LSB message.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {number} lsb - Bank LSB (0-127)
     */
    bankChangeLSB(channel, lsb) {
        this._ensurePlayer();
        this._module._adl_rt_bankChangeLSB(this._player, channel, lsb);
    }

    // =========================================================================
    // Raw OPL3 Access
    // =========================================================================

    /**
     * Write a raw OPL3 register on a specific chip.
     *
     * Bypasses the MIDI voice allocator. The caller is responsible for the
     * state of targeted channels. Reserve channels first via
     * {@link reserveChipChannels} to prevent the MIDI driver from
     * overwriting your register state.
     *
     * @param {number} chipId - Zero-based chip index (0 to getNumChipsObtained()-1)
     * @param {number} reg - OPL3 register address (0x000-0x1FF, bit 8 selects bank)
     * @param {number} value - Register value (0-255)
     * @returns {boolean} True on success, false if chipId is out of range
     */
    rawOPL3(chipId, reg, value) {
        this._ensurePlayer();
        return this._module._adl_rt_rawOPL3(this._player, chipId, reg, value) === 1;
    }

    /**
     * Reserve chip channels so the MIDI voice allocator will not use them.
     *
     * After reservation, use {@link rawOPL3} to drive those channels
     * directly. Pass channelMask = 0 to release all reservations.
     *
     * @param {number} chipId - Zero-based chip index (0 to getNumChipsObtained()-1)
     * @param {number} channelMask - Bitmask of per-chip channels to reserve
     *   (bits 0-22, where bit N reserves per-chip channel N)
     * @returns {boolean} True on success
     * @throws {Error} If the device is invalid
     */
    reserveChipChannels(chipId, channelMask) {
        this._ensurePlayer();
        const result = this._module._adl_reserveChipChannels(this._player, chipId, channelMask);
        if (result === -1) {
            throw new Error('Invalid device');
        }
        return result === 0;
    }

    /**
     * Read back the chip-channel reservation mask.
     *
     * @param {number} chipId - Zero-based chip index
     * @returns {number} Reservation bitmask (0 if invalid chipId)
     */
    getReservedChipChannels(chipId) {
        this._ensurePlayer();
        return this._module._adl_getReservedChipChannels(this._player, chipId);
    }

    /**
     * Generate audio samples (real-time synthesis).
     *
     * @param {number} frames - Number of stereo frames to generate
     * @returns {Float32Array} Stereo interleaved audio samples (-1 to +1)
     */
    generate(frames) {
        this._ensurePlayer();

        const samples = frames * 2; // Stereo
        const bytes = samples * 2;  // Int16

        // Allocate/reuse buffer
        if (!this._audioBufferPtr || !this._audioBuffer || this._audioBuffer.length < samples) {
            if (this._audioBufferPtr) {
                this._module._free(this._audioBufferPtr);
            }
            this._audioBufferPtr = this._module._malloc(bytes);
            this._audioBuffer = new Float32Array(samples);
        }

        // Generate audio (Int16 output)
        this._module._adl_generate(this._player, samples, this._audioBufferPtr);

        // Convert Int16 to Float32
        const heap16 = this._module.HEAP16;
        const offset = /** @type {number} */ (this._audioBufferPtr) >> 1; // Byte offset to Int16 offset
        for (let i = 0; i < samples; i++) {
            /** @type {Float32Array} */ (this._audioBuffer)[i] = heap16[offset + i] / 32768;
        }

        return /** @type {Float32Array} */ (this._audioBuffer).slice(0, samples);
    }

    // =========================================================================
    // MIDI File Playback
    // =========================================================================

    /**
     * Load a MIDI file from data.
     *
     * On success the song-local track control state is rebuilt from the new
     * file's track count: every track starts enabled and any solo record from
     * the previous song is cleared (track settings never carry over). The
     * fixed 16-channel enable state is retained (channels are a global MIDI
     * domain) and the full control state is re-applied to the newly loaded
     * player so the engine and the queryable state stay in sync.
     *
     * @param {ArrayBuffer|Uint8Array} data - MIDI file data
     * @returns {boolean} True if successful
     */
    loadMidi(data) {
        this._ensurePlayer();
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;

        const ptr = this._module._malloc(bytes.length);
        this._module.HEAPU8.set(bytes, ptr);

        const result = this._module._adl_openData(this._player, ptr, bytes.length);

        this._module._free(ptr);

        if (result === 0) {
            const trackCount = this._module._adl_trackCount(this._player);
            this._resetTrackState(trackCount);
            this.applyPlaybackState();
        }

        return result === 0;
    }

    /**
     * Get the music title of the loaded MIDI file.
     *
     * @returns {string} Title or empty string
     */
    getMusicTitle() {
        this._ensurePlayer();
        const ptr = this._module._adl_metaMusicTitle(this._player);
        return ptr ? this._module.UTF8ToString(ptr) : '';
    }

    /**
     * Get the copyright notice of the loaded MIDI file.
     *
     * @returns {string} Copyright or empty string
     */
    getMusicCopyright() {
        this._ensurePlayer();
        const ptr = this._module._adl_metaMusicCopyright(this._player);
        return ptr ? this._module.UTF8ToString(ptr) : '';
    }

    /**
     * Get the number of track titles in the loaded MIDI file.
     *
     * @returns {number} Number of track titles
     */
    getTrackTitleCount() {
        this._ensurePlayer();
        return this._module._adl_metaTrackTitleCount(this._player);
    }

    /**
     * Get a track title by index.
     *
     * @param {number} index - Track title index
     * @returns {string} Track title or empty string
     */
    getTrackTitle(index) {
        this._ensurePlayer();
        const ptr = this._module._adl_metaTrackTitle(this._player, index);
        return ptr ? this._module.UTF8ToString(ptr) : '';
    }

    /**
     * Get the number of MIDI markers in the loaded file.
     *
     * @returns {number} Number of markers
     */
    getMarkerCount() {
        this._ensurePlayer();
        return this._module._adl_metaMarkerCount(this._player);
    }

    /**
     * Play MIDI file and generate audio.
     *
     * @param {number} frames - Number of stereo frames to generate
     * @returns {Float32Array} Stereo interleaved audio samples (-1 to +1)
     */
    play(frames) {
        this._ensurePlayer();

        const samples = frames * 2;
        const bytes = samples * 2;

        if (!this._audioBufferPtr || !this._audioBuffer || this._audioBuffer.length < samples) {
            if (this._audioBufferPtr) {
                this._module._free(this._audioBufferPtr);
            }
            this._audioBufferPtr = this._module._malloc(bytes);
            this._audioBuffer = new Float32Array(samples);
        }

        this._module._adl_play(this._player, samples, this._audioBufferPtr);

        const heap16 = this._module.HEAP16;
        const offset = /** @type {number} */ (this._audioBufferPtr) >> 1;
        for (let i = 0; i < samples; i++) {
            /** @type {Float32Array} */ (this._audioBuffer)[i] = heap16[offset + i] / 32768;
        }

        return /** @type {Float32Array} */ (this._audioBuffer).slice(0, samples);
    }

    /**
     * Get the current playback position in seconds.
     *
     * @returns {number} Position in seconds
     */
    get position() {
        this._ensurePlayer();
        return this._module._adl_positionTell(this._player);
    }

    /**
     * Get the total duration in seconds.
     *
     * @returns {number} Duration in seconds
     */
    get duration() {
        this._ensurePlayer();
        return this._module._adl_totalTimeLength(this._player);
    }

    /**
     * Seek to a position.
     *
     * After the position jump the current track/channel control state is
     * re-dispatched to the synthesizer so mute and solo settings remain in
     * effect (the sequencer re-syncs its track state during a seek).
     *
     * @param {number} seconds - Position in seconds
     * @returns {boolean} True if the control state was re-applied successfully
     */
    seek(seconds) {
        this._ensurePlayer();
        this._module._adl_positionSeek(this._player, seconds);
        return this.applyPlaybackState();
    }

    /**
     * Rewind to the beginning.
     *
     * As with {@link seek}, the current track/channel control state is
     * re-dispatched after the rewind so mute and solo survive the jump.
     *
     * @returns {boolean} True if the control state was re-applied successfully
     */
    rewind() {
        this._ensurePlayer();
        this._module._adl_positionRewind(this._player);
        return this.applyPlaybackState();
    }

    /**
     * Check if playback has reached the end.
     *
     * @returns {boolean} True if at end
     */
    get atEnd() {
        this._ensurePlayer();
        return this._module._adl_atEnd(this._player) !== 0;
    }

    /**
     * Enable/disable looping.
     *
     * @param {boolean} enabled
     */
    setLoopEnabled(enabled) {
        this._ensurePlayer();
        this._module._adl_setLoopEnabled(this._player, enabled ? 1 : 0);
    }

    /**
     * Set the number of loop repetitions.
     *
     * @param {number} count - Loop count (-1 = infinite, 0 = no loops, 1+ = number of loops)
     */
    setLoopCount(count) {
        this._ensurePlayer();
        this._module._adl_setLoopCount(this._player, count);
    }

    /**
     * Enable/disable loop hooks only mode.
     *
     * @param {boolean} enabled
     */
    setLoopHooksOnly(enabled) {
        this._ensurePlayer();
        this._module._adl_setLoopHooksOnly(this._player, enabled ? 1 : 0);
    }

    /**
     * Get the loop start time in seconds.
     *
     * @returns {number} Loop start time in seconds
     */
    getLoopStartTime() {
        this._ensurePlayer();
        return this._module._adl_loopStartTime(this._player);
    }

    /**
     * Get the loop end time in seconds.
     *
     * @returns {number} Loop end time in seconds
     */
    getLoopEndTime() {
        this._ensurePlayer();
        return this._module._adl_loopEndTime(this._player);
    }

    /**
     * Select a song number for multi-song MIDI files.
     *
     * Switching songs changes the set of tracks, so the song-local track
     * state is rebuilt from the new song's track count and any solo record
     * from the previous song is cleared. The channel state is retained and
     * the full control state is re-applied after the switch.
     *
     * @param {number} num - Song number (0-based)
     * @returns {boolean} True if the control state was re-applied successfully
     */
    selectSongNum(num) {
        this._ensurePlayer();
        this._module._adl_selectSongNum(this._player, num);
        const trackCount = this._module._adl_trackCount(this._player);
        this._resetTrackState(trackCount);
        return this.applyPlaybackState();
    }

    /**
     * Get the number of songs in the loaded MIDI file.
     *
     * @returns {number} Number of songs
     */
    getSongsCount() {
        this._ensurePlayer();
        return this._module._adl_getSongsCount(this._player);
    }

    /**
     * Get the number of tracks in the loaded MIDI file.
     *
     * @returns {number} Number of tracks
     */
    getTrackCount() {
        this._ensurePlayer();
        return this._module._adl_trackCount(this._player);
    }

    // =========================================================================
    // Playback Control State (track options + channel enablement)
    // =========================================================================
    //
    // The WASM build only exposes one-shot setters for track options and
    // channel enablement (there are no getters), and libADLMIDI's native
    // SOLO handling is sticky: cancelling solo on the soloed track does not
    // restore the tracks it muted. AdlMidiCore therefore keeps the queryable
    // state below as the single source of truth and pushes an explicit, fully
    // resolved configuration to the engine whenever the state changes or the
    // playback position/song changes.

    /**
     * Rebuild the song-local track control state for a newly loaded song.
     *
     * Every track starts enabled with no active solo; previous track mutes
     * and solo records are discarded so they cannot leak onto the new song.
     *
     * @private
     * @param {number} trackCount - Track count reported by the engine
     */
    _resetTrackState(trackCount) {
        const count = Number.isInteger(trackCount) && trackCount > 0 ? trackCount : 0;
        this._trackCount = count;
        this._trackEnabled = Array.from({ length: count }, () => true);
        this._soloTrack = null;
    }

    /**
     * Validate a song-local track index.
     *
     * @private
     * @param {unknown} track
     * @returns {boolean}
     */
    _isValidTrackIndex(track) {
        return typeof track === 'number' && Number.isInteger(track)
            && track >= 0 && track < this._trackCount;
    }

    /**
     * Validate a fixed MIDI channel index (0-15).
     *
     * @private
     * @param {unknown} channel
     * @returns {boolean}
     */
    _isValidChannelIndex(channel) {
        return typeof channel === 'number' && Number.isInteger(channel)
            && channel >= 0 && channel <= 15;
    }

    /**
     * Whether a track is effectively silent under the current state
     * (its own mute preference or an active solo on another track).
     *
     * @private
     * @param {number} index
     * @returns {boolean}
     */
    _isTrackEffectivelyMuted(index) {
        if (this._soloTrack !== null) {
            return index !== this._soloTrack;
        }
        return !this._trackEnabled[index];
    }

    /**
     * Resolve the explicit TrackOption (ON/OFF) to push to the engine for a
     * track. Solo is translated into explicit per-track muting so the
     * restore-on-cancel semantics are owned by this state layer.
     *
     * @private
     * @param {number} index
     * @returns {number} TrackOption.ON or TrackOption.OFF
     */
    _effectiveTrackOption(index) {
        return this._isTrackEffectivelyMuted(index) ? TrackOption.OFF : TrackOption.ON;
    }

    /**
     * Push the resolved track options for every track to the WASM engine.
     *
     * @private
     * @returns {boolean} True if every engine call succeeded
     */
    _dispatchTrackOptions() {
        let ok = true;
        for (let i = 0; i < this._trackCount; i++) {
            const rc = this._module._adl_setTrackOptions(
                this._player, i, this._effectiveTrackOption(i)
            );
            if (rc !== 0) {
                ok = false;
            }
        }
        return ok;
    }

    /**
     * Push the 16 channel enable flags to the WASM engine.
     *
     * @private
     * @returns {boolean} True if every engine call succeeded
     */
    _dispatchChannelStates() {
        let ok = true;
        for (let channel = 0; channel < 16; channel++) {
            const rc = this._module._adl_setChannelEnabled(
                this._player, channel, this._channelEnabled[channel] === 1 ? 1 : 0
            );
            if (rc !== 0) {
                ok = false;
            }
        }
        return ok;
    }

    /**
     * Batch-apply the current track options and channel enable state to the
     * synthesizer.
     *
     * Call this after a position jump (seek/rewind) or a song switch when the
     * control state needs to be re-issued; {@link seek}, {@link rewind},
     * {@link loadMidi} and {@link selectSongNum} already call it internally.
     * It is also useful after swapping the underlying player/module.
     *
     * @returns {boolean} True if all state was dispatched successfully
     */
    applyPlaybackState() {
        this._ensurePlayer();
        const tracksOk = this._dispatchTrackOptions();
        const channelsOk = this._dispatchChannelStates();
        return tracksOk && channelsOk;
    }

    /**
     * Alias for {@link applyPlaybackState} — batch re-dispatch the current
     * track options and channel enable state to the synthesizer.
     *
     * @returns {boolean} True if all state was dispatched successfully
     */
    applyControlState() {
        return this.applyPlaybackState();
    }

    /**
     * Reset all playback control state to defaults (every track enabled, no
     * solo, all 16 channels enabled) and apply it to the engine.
     *
     * @returns {boolean} True if the default state was applied successfully
     */
    resetPlaybackState() {
        this._ensurePlayer();
        this._resetTrackState(this._trackCount);
        this._channelEnabled.fill(1);
        return this.applyPlaybackState();
    }

    /**
     * Set track options (enable, mute, or solo) and record the state so it
     * can be read back with {@link getTrackOptions}.
     *
     * TrackOption semantics match libADLMIDI:
     * - {@link TrackOption.ON} (1): enable the track; cancels a solo on it.
     * - {@link TrackOption.OFF} (2): mute the track; cancels a solo on it.
     * - {@link TrackOption.SOLO} (3): solo this track — all other tracks are
     *   muted. Cancelling the solo (ON/OFF on the soloed track) restores each
     *   track's own previous enable/mute preference.
     *
     * Out-of-range track indices and unsupported option values return false
     * instead of throwing. Passing 0 keeps the legacy silent no-op behavior
     * and returns true without changing state.
     *
     * @param {number} track - Song-local track index (0 to getTrackCount()-1)
     * @param {number} options - TrackOption.ON (1), TrackOption.OFF (2),
     *   or TrackOption.SOLO (3)
     * @returns {boolean} True if the state was valid and applied
     */
    setTrackOptions(track, options) {
        this._ensurePlayer();

        if (!this._isValidTrackIndex(track)) {
            return false;
        }

        const option = Number(options);

        // Legacy compatibility: the original wrapper documented option 0 as
        // a silent no-op that returns true without changing state.
        if (option === 0) {
            return true;
        }

        if (option !== TrackOption.ON
            && option !== TrackOption.OFF
            && option !== TrackOption.SOLO) {
            return false;
        }

        if (option === TrackOption.SOLO) {
            // The soloed track must be audible regardless of a prior mute.
            this._trackEnabled[track] = true;
            this._soloTrack = track;
        } else if (option === TrackOption.OFF) {
            this._trackEnabled[track] = false;
            if (this._soloTrack === track) {
                this._soloTrack = null;
            }
        } else {
            this._trackEnabled[track] = true;
            if (this._soloTrack === track) {
                this._soloTrack = null;
            }
        }

        return this._dispatchTrackOptions();
    }

    /**
     * Read back the logical TrackOption of a track.
     *
     * For the currently soloed track this returns {@link TrackOption.SOLO};
     * for a user-muted track {@link TrackOption.OFF}; otherwise
     * {@link TrackOption.ON}. The stored preference of non-soloed tracks is
     * preserved while another track is soloed.
     *
     * @param {number} track - Track index
     * @returns {number|null} TrackOption value (1/2/3), or null when the
     *   track index is out of range
     */
    getTrackOptions(track) {
        if (!this._isValidTrackIndex(track)) {
            return null;
        }
        if (this._soloTrack === track) {
            return TrackOption.SOLO;
        }
        return this._trackEnabled[track] ? TrackOption.ON : TrackOption.OFF;
    }

    /**
     * Alias for {@link getTrackOptions}.
     *
     * @param {number} track - Track index
     * @returns {number|null} TrackOption value (1/2/3) or null
     */
    getTrackOption(track) {
        return this.getTrackOptions(track);
    }

    /**
     * Query the full control state of one track.
     *
     * @param {number} track - Track index
     * @returns {{index: number, option: number, enabled: boolean, solo: boolean, effectiveMuted: boolean}|null}
     *   Track state or null for an out-of-range index
     */
    getTrackState(track) {
        if (!this._isValidTrackIndex(track)) {
            return null;
        }
        const enabled = this._trackEnabled[track];
        const solo = this._soloTrack === track;
        const option = solo
            ? TrackOption.SOLO
            : (enabled ? TrackOption.ON : TrackOption.OFF);
        return {
            index: track,
            option,
            enabled,
            solo,
            effectiveMuted: this._isTrackEffectivelyMuted(track),
        };
    }

    /**
     * Whether a track is effectively audible under the current state.
     *
     * @param {number} track - Track index
     * @returns {boolean|null} True if audible, false if muted/soloed-out,
     *   or null for an out-of-range index
     */
    isTrackEnabled(track) {
        const state = this.getTrackState(track);
        return state ? !state.effectiveMuted : null;
    }

    /**
     * Whether a track is effectively muted under the current state.
     *
     * @param {number} track - Track index
     * @returns {boolean|null} True if muted, or null for an out-of-range index
     */
    isTrackMuted(track) {
        const state = this.getTrackState(track);
        return state ? state.effectiveMuted : null;
    }

    /**
     * Get a snapshot of the complete queryable playback control state.
     *
     * @returns {{
     *   trackCount: number,
     *   soloTrack: number|null,
     *   tracks: Array<{index: number, option: number, enabled: boolean, solo: boolean, effectiveMuted: boolean}>,
     *   channels: boolean[]
     * }} A fresh snapshot (the arrays are copies)
     */
    getPlaybackState() {
        const tracks = [];
        for (let index = 0; index < this._trackCount; index++) {
            const enabled = this._trackEnabled[index];
            const solo = this._soloTrack === index;
            const option = solo
                ? TrackOption.SOLO
                : (enabled ? TrackOption.ON : TrackOption.OFF);
            tracks.push({
                index,
                option,
                enabled,
                solo,
                effectiveMuted: this._isTrackEffectivelyMuted(index),
            });
        }

        return {
            trackCount: this._trackCount,
            soloTrack: this._soloTrack,
            tracks,
            channels: Array.from(this._channelEnabled, (value) => value === 1),
        };
    }

    /**
     * Alias for {@link getPlaybackState}.
     *
     * @returns {{
     *   trackCount: number,
     *   soloTrack: number|null,
     *   tracks: Array<Object>,
     *   channels: boolean[]
     * }} A fresh snapshot of the playback control state
     */
    getPlaybackControlState() {
        return this.getPlaybackState();
    }

    /**
     * Enable or disable a MIDI channel (0-15).
     *
     * The choice is recorded and can be read back with
     * {@link getChannelEnabled}; it persists across song loads and is
     * re-applied by {@link applyPlaybackState} and the seek/rewind/song
     * switch paths. Out-of-range channels return false instead of throwing.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @param {boolean} enabled - Whether to enable the channel
     * @returns {boolean} True if the channel index is valid and the engine accepted it
     */
    setChannelEnabled(channel, enabled) {
        this._ensurePlayer();

        if (!this._isValidChannelIndex(channel)) {
            return false;
        }

        const value = enabled ? 1 : 0;
        this._channelEnabled[channel] = value;
        return this._module._adl_setChannelEnabled(this._player, channel, value) === 0;
    }

    /**
     * Read back whether a MIDI channel is enabled.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @returns {boolean|null} True/False for a valid channel, or null when
     *   the channel index is out of range
     */
    getChannelEnabled(channel) {
        if (!this._isValidChannelIndex(channel)) {
            return null;
        }
        return this._channelEnabled[channel] === 1;
    }

    /**
     * Alias for {@link getChannelEnabled}.
     *
     * @param {number} channel - MIDI channel (0-15)
     * @returns {boolean|null} Channel enabled state or null
     */
    isChannelEnabled(channel) {
        return this.getChannelEnabled(channel);
    }

    /**
     * Get the enable state of all 16 MIDI channels.
     *
     * @returns {boolean[]} Fresh array of 16 booleans (true = enabled)
     */
    getChannelStates() {
        return Array.from(this._channelEnabled, (value) => value === 1);
    }

    /**
     * Set playback tempo multiplier.
     *
     * @param {number} tempo - Tempo multiplier (1.0 = normal)
     */
    setTempo(tempo) {
        this._ensurePlayer();
        this._module._adl_setTempo(this._player, tempo);
    }

    // =========================================================================
    // Bank Management
    // =========================================================================

    /**
     * Reserve a number of banks.
     *
     * @param {number} count - Number of banks to reserve
     * @returns {boolean} True if successful
     */
    reserveBanks(count) {
        this._ensurePlayer();
        // adl_reserveBanks returns the resulting capacity (>= 0), not 0 on success
        return this._module._adl_reserveBanks(this._player, count) >= 0;
    }

    /**
     * Get the bank ID for a given bank identifier.
     *
     * @param {Object} bankId - Bank identifier
     * @param {boolean|number} bankId.percussive - True/1 for percussion, false/0 for melodic
     * @param {number} bankId.msb - Bank MSB
     * @param {number} bankId.lsb - Bank LSB
     * @returns {{percussive: number, msb: number, lsb: number}|null} Bank ID or null if not found
     */
    getBankId(bankId) {
        this._ensurePlayer();
        const bankIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
        this._module.HEAPU8[bankIdPtr] = bankId.percussive ? 1 : 0;
        this._module.HEAPU8[bankIdPtr + 1] = bankId.msb || 0;
        this._module.HEAPU8[bankIdPtr + 2] = bankId.lsb || 0;

        const bankPtr = this._module._malloc(SIZEOF_ADL_BANK);
        const bankResult = this._module._adl_getBank(this._player, bankIdPtr, 0, bankPtr);

        let result = null;
        if (bankResult === 0) {
            const outIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
            const idResult = this._module._adl_getBankId(this._player, bankPtr, outIdPtr);
            if (idResult === 0) {
                result = {
                    percussive: this._module.HEAPU8[outIdPtr],
                    msb: this._module.HEAPU8[outIdPtr + 1],
                    lsb: this._module.HEAPU8[outIdPtr + 2],
                };
            }
            this._module._free(outIdPtr);
        }
        this._module._free(bankIdPtr);
        this._module._free(bankPtr);
        return result;
    }

    /**
     * Remove a bank by its identifier.
     *
     * @param {Object} bankId - Bank identifier
     * @param {boolean|number} bankId.percussive - True/1 for percussion, false/0 for melodic
     * @param {number} bankId.msb - Bank MSB
     * @param {number} bankId.lsb - Bank LSB
     * @returns {boolean} True if successfully removed
     */
    removeBank(bankId) {
        this._ensurePlayer();
        const bankIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
        this._module.HEAPU8[bankIdPtr] = bankId.percussive ? 1 : 0;
        this._module.HEAPU8[bankIdPtr + 1] = bankId.msb || 0;
        this._module.HEAPU8[bankIdPtr + 2] = bankId.lsb || 0;

        const bankPtr = this._module._malloc(SIZEOF_ADL_BANK);
        const bankResult = this._module._adl_getBank(this._player, bankIdPtr, 0, bankPtr);

        let success = false;
        if (bankResult === 0) {
            success = this._module._adl_removeBank(this._player, bankPtr) === 0;
        }

        this._module._free(bankIdPtr);
        this._module._free(bankPtr);
        return success;
    }

    /**
     * Load an embedded bank into a custom bank slot.
     *
     * @param {Object} bankId - Target bank identifier
     * @param {boolean|number} bankId.percussive - True/1 for percussion, false/0 for melodic
     * @param {number} bankId.msb - Bank MSB
     * @param {number} bankId.lsb - Bank LSB
     * @param {number} num - Embedded bank number to load
     * @returns {boolean} True if successful
     */
    loadEmbeddedBank(bankId, num) {
        this._ensurePlayer();
        const bankIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
        this._module.HEAPU8[bankIdPtr] = bankId.percussive ? 1 : 0;
        this._module.HEAPU8[bankIdPtr + 1] = bankId.msb || 0;
        this._module.HEAPU8[bankIdPtr + 2] = bankId.lsb || 0;

        const bankPtr = this._module._malloc(SIZEOF_ADL_BANK);

        // Check if bank already exists (flag=0) before creating
        const existed = this._module._adl_getBank(this._player, bankIdPtr, 0, bankPtr) === 0;
        // Get or create the bank slot (flag=1)
        const bankResult = existed ? 0 : this._module._adl_getBank(this._player, bankIdPtr, 1, bankPtr);

        let success = false;
        if (bankResult === 0) {
            success = this._module._adl_loadEmbeddedBank(this._player, bankPtr, num) === 0;
            // Clean up: if we created a new slot but load failed, remove it
            if (!success && !existed) {
                this._module._adl_removeBank(this._player, bankPtr);
            }
        }

        this._module._free(bankIdPtr);
        this._module._free(bankPtr);
        return success;
    }

    // =========================================================================
    // Instrument Access
    // =========================================================================

    /**
     * Get an instrument from a bank.
     *
     * @param {Object} bankId - Bank identifier
     * @param {number} bankId.percussive - 0 for melodic, 1 for percussion
     * @param {number} bankId.msb - Bank MSB
     * @param {number} bankId.lsb - Bank LSB
     * @param {number} program - Program number (0-127)
     * @returns {import('./utils/struct.js').Instrument|null} Instrument or null if not found
     */
    getInstrument(bankId, program) {
        this._ensurePlayer();

        // Allocate bank ID struct
        const bankIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
        this._module.HEAPU8[bankIdPtr] = bankId.percussive || 0;
        this._module.HEAPU8[bankIdPtr + 1] = bankId.msb || 0;
        this._module.HEAPU8[bankIdPtr + 2] = bankId.lsb || 0;

        // Allocate bank struct
        const bankPtr = this._module._malloc(SIZEOF_ADL_BANK);

        // Get bank (create if needed)
        const bankResult = this._module._adl_getBank(this._player, bankIdPtr, 1, bankPtr);

        let instrument = null;
        if (bankResult === 0) {
            // Allocate instrument struct
            const instPtr = this._module._malloc(SIZEOF_ADL_INSTRUMENT);

            const result = this._module._adl_getInstrument(
                this._player,
                bankPtr,
                program,
                instPtr
            );

            if (result === 0) {
                const bytes = this._module.HEAPU8.slice(instPtr, instPtr + SIZEOF_ADL_INSTRUMENT);
                instrument = decodeInstrument(bytes);
            }

            this._module._free(instPtr);
        }

        this._module._free(bankIdPtr);
        this._module._free(bankPtr);

        return instrument;
    }

    /**
     * Set an instrument in a bank.
     *
     * @param {Object} bankId - Bank identifier
     * @param {number} bankId.percussive - 0 for melodic, 1 for percussion
     * @param {number} bankId.msb - Bank MSB
     * @param {number} bankId.lsb - Bank LSB
     * @param {number} program - Program number (0-127)
     * @param {import('./utils/struct.js').Instrument} instrument - Instrument to set
     * @returns {boolean} True if successful
     */
    setInstrument(bankId, program, instrument) {
        this._ensurePlayer();

        // Allocate bank ID struct
        const bankIdPtr = this._module._malloc(SIZEOF_ADL_BANK_ID);
        this._module.HEAPU8[bankIdPtr] = bankId.percussive || 0;
        this._module.HEAPU8[bankIdPtr + 1] = bankId.msb || 0;
        this._module.HEAPU8[bankIdPtr + 2] = bankId.lsb || 0;

        // Allocate bank struct
        const bankPtr = this._module._malloc(SIZEOF_ADL_BANK);

        // Get bank (create if needed)
        const bankResult = this._module._adl_getBank(this._player, bankIdPtr, 1, bankPtr);

        let success = false;
        if (bankResult === 0) {
            // Encode and write instrument
            const bytes = encodeInstrument(instrument);
            const instPtr = this._module._malloc(SIZEOF_ADL_INSTRUMENT);
            this._module.HEAPU8.set(bytes, instPtr);

            const result = this._module._adl_setInstrument(
                this._player,
                bankPtr,
                program,
                instPtr
            );

            success = result === 0;
            this._module._free(instPtr);
        }

        this._module._free(bankIdPtr);
        this._module._free(bankPtr);

        return success;
    }

    // =========================================================================
    // Real-time SysEx
    // =========================================================================

    /**
     * Send a System Exclusive (SysEx) message.
     *
     * @param {Uint8Array|ArrayBuffer} data - SysEx message data
     * @returns {boolean} True if successful
     */
    systemExclusive(data) {
        this._ensurePlayer();
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
        const ptr = this._module._malloc(bytes.length);
        this._module.HEAPU8.set(bytes, ptr);
        const result = this._module._adl_rt_systemExclusive(this._player, ptr, bytes.length);
        this._module._free(ptr);
        // adl_rt_systemExclusive returns 1 when processed, 0 when rejected
        return result !== 0;
    }

    // =========================================================================
    // Debug / Diagnostics
    // =========================================================================

    /**
     * Describe the current state of all channels (debug utility).
     *
     * @returns {{text: string, attr: Uint8Array}} Channel state text and raw per-channel attribute bytes
     */
    describeChannels() {
        this._ensurePlayer();
        // Size buffers based on actual chip count (~23 channels per OPL3 chip)
        const numChips = this._module._adl_getNumChipsObtained(this._player);
        const size = Math.max(256, (numChips + 1) * 23);
        const textPtr = this._module._malloc(size);
        const attrPtr = this._module._malloc(size);
        this._module._adl_describeChannels(this._player, textPtr, attrPtr, size);
        const text = this._module.UTF8ToString(textPtr);
        // attr contains raw per-channel bytes; one byte per channel char in text
        const attr = this._module.HEAPU8.slice(attrPtr, attrPtr + text.length);
        this._module._free(textPtr);
        this._module._free(attrPtr);
        return { text, attr };
    }

    // =========================================================================
    // Direct Module Access
    // =========================================================================

    /**
     * Get the raw Emscripten module for advanced usage.
     *
     * @returns {Object} The raw WASM module
     */
    get module() {
        return this._module;
    }

    /**
     * Get the raw player pointer for advanced usage.
     *
     * @returns {number|null} Player pointer
     */
    get player() {
        return this._player;
    }

    /**
     * Get the sample rate.
     *
     * @returns {number} Sample rate in Hz
     */
    get sampleRate() {
        return this._sampleRate;
    }

    // =========================================================================
    // Private
    // =========================================================================

    /** @private */
    _ensurePlayer() {
        if (!this._player) {
            throw new Error('Synthesizer not initialized - call init() first');
        }
    }
}

export default AdlMidiCore;
