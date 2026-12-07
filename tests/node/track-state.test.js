/**
 * Tests for AdlMidiCore queryable playback control state.
 *
 * Covers the stateful track options (ON / OFF / SOLO) and MIDI channel
 * enablement added to the low-level core interface:
 *   - settings are readable back after being applied;
 *   - loadMidi rebuilds song-local track state from the new track count and
 *     clears old solo records (track settings never carry between songs);
 *   - the fixed 16-channel state keeps its default-all-enabled semantics and
 *     explicit choices across song loads;
 *   - out-of-range track/channel indices return false / null instead of
 *     throwing;
 *   - solo follows libADLMIDI TrackOption semantics: soloing one track mutes
 *     the others and cancelling solo restores each track's own preference;
 *   - applyPlaybackState() batch-dispatches the state, and seek/rewind/
 *     selectSongNum re-dispatch it so jumps keep mute/solo effective;
 *   - end-to-end audio checks on test-files/canyon.mid (Format 0, one track).
 *
 * Multi-track solo paths use a small in-memory Standard MIDI File because
 * canyon.mid is a Format-0 file with a single MTrk.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const CORE_PATH = join(REPO_ROOT, 'dist', 'libadlmidi.nuked.core.js');
const CANYON_PATH = join(REPO_ROOT, 'test-files', 'canyon.mid');

let AdlMidiCore;
let TrackOption;

beforeAll(async () => {
    const coreModule = await import('../../src/core.js');
    AdlMidiCore = coreModule.AdlMidiCore;
    TrackOption = coreModule.TrackOption;
});

const canyonData = readFileSync(CANYON_PATH);

// ---------------------------------------------------------------------------
// Minimal Standard MIDI File (format 1) builder for multi-track scenarios.
// Track 0 is a tempo/meta track; every following track carries one sustained
// note on its own MIDI channel.
// ---------------------------------------------------------------------------

function vlq(value) {
    const bytes = [value & 0x7f];
    let v = value >> 7;
    while (v > 0) {
        bytes.push((v & 0x7f) | 0x80);
        v >>= 7;
    }
    return Buffer.from(bytes.reverse());
}

function midiChunk(id, body) {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'ascii');
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
}

function midiEvent(delta, ...bytes) {
    return Buffer.concat([vlq(delta), Buffer.from(bytes)]);
}

function metaEvent(delta, type, data) {
    return midiEvent(delta, 0xff, type, data.length, ...data);
}

/**
 * Build a format-1 SMF with one tempo track and `noteCount` note tracks.
 * Track indices reported by the engine include the tempo track (index 0).
 *
 * @param {{noteCount?: number, notes?: number[], noteDurationTicks?: number}} [options]
 * @returns {Buffer}
 */
function buildMultiTrackMidi(options = {}) {
    const noteCount = options.noteCount ?? 3;
    const ppq = 480;
    const noteDurationTicks = options.noteDurationTicks ?? ppq * 4; // 2 seconds
    const notes = options.notes
        ?? Array.from({ length: noteCount }, (_, i) => 60 + i * 4); // C4 E4 G4 ...

    const trackCount = notes.length + 1;
    const header = Buffer.alloc(14);
    header.write('MThd', 0, 'ascii');
    header.writeUInt32BE(6, 4);
    header.writeUInt16BE(1, 8); // format 1
    header.writeUInt16BE(trackCount, 10);
    header.writeUInt16BE(ppq, 12);

    const tempoTrack = Buffer.concat([
        metaEvent(0, 0x51, [0x07, 0xa1, 0x20]), // 500000 us per quarter
        metaEvent(0, 0x58, [0x04, 0x02, 0x18, 0x08]), // 4/4
        midiEvent(0, 0xff, 0x2f, 0x00),
    ]);

    const noteTracks = notes.map((note, i) => {
        const channel = i % 16;
        return Buffer.concat([
            midiEvent(0, 0xc0 | channel, 0x00), // program change -> program 0
            midiEvent(0, 0xb0 | channel, 0x07, 100), // volume
            midiEvent(0, 0x90 | channel, note, 100), // note on
            midiEvent(noteDurationTicks, 0x80 | channel, note, 0), // note off
            midiEvent(0, 0xff, 0x2f, 0x00),
        ]);
    });

    return Buffer.concat([
        header,
        midiChunk('MTrk', tempoTrack),
        ...noteTracks.map((track) => midiChunk('MTrk', track)),
    ]);
}

/**
 * Create and initialize a core instance, optionally loading MIDI data.
 * @param {Buffer|Uint8Array} [midiData]
 * @returns {Promise<InstanceType<typeof AdlMidiCore>>}
 */
async function createSynth(midiData) {
    const synth = await AdlMidiCore.create({ corePath: CORE_PATH });
    synth.init(44100);
    synth.setBank(72);
    if (midiData !== undefined) {
        expect(synth.loadMidi(midiData)).toBe(true);
    }
    return synth;
}

/** Measure peak/RMS of the stereo Float32Array returned by play(). */
function audioMetrics(samples) {
    let peak = 0;
    let sumSquares = 0;
    for (let i = 0; i < samples.length; i++) {
        const value = Math.abs(samples[i]);
        if (value > peak) {
            peak = value;
        }
        sumSquares += samples[i] * samples[i];
    }
    return { peak, rms: Math.sqrt(sumSquares / samples.length) };
}

describe('AdlMidiCore Playback Control State - readback', () => {
    let synth;

    afterEach(() => {
        vi.restoreAllMocks();
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    it('reports default track options and all-enabled channels after loading canyon.mid', async () => {
        synth = await createSynth(canyonData);

        expect(synth.getTrackCount()).toBe(1);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackOption(0)).toBe(TrackOption.ON);

        const state = synth.getPlaybackState();
        expect(state.trackCount).toBe(1);
        expect(state.soloTrack).toBeNull();
        expect(state.tracks).toHaveLength(1);
        expect(state.tracks[0]).toMatchObject({
            index: 0,
            option: TrackOption.ON,
            enabled: true,
            solo: false,
            effectiveMuted: false,
        });

        expect(state.channels).toHaveLength(16);
        expect(state.channels.every((enabled) => enabled === true)).toBe(true);
        expect(synth.getChannelEnabled(0)).toBe(true);
        expect(synth.getChannelEnabled(15)).toBe(true);
        expect(synth.isChannelEnabled(7)).toBe(true);
        expect(synth.getChannelStates()).toEqual(new Array(16).fill(true));
    });

    it('reads back track mute and enable switching', async () => {
        synth = await createSynth(canyonData);

        expect(synth.setTrackOptions(0, TrackOption.OFF)).toBe(true);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.OFF);
        expect(synth.getTrackOption(0)).toBe(TrackOption.OFF);
        expect(synth.getTrackState(0)).toMatchObject({
            option: TrackOption.OFF,
            enabled: false,
            solo: false,
            effectiveMuted: true,
        });
        expect(synth.isTrackMuted(0)).toBe(true);
        expect(synth.isTrackEnabled(0)).toBe(false);
        expect(synth.getPlaybackState().tracks[0].option).toBe(TrackOption.OFF);

        expect(synth.setTrackOptions(0, TrackOption.ON)).toBe(true);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackState(0).effectiveMuted).toBe(false);
        expect(synth.isTrackEnabled(0)).toBe(true);
    });

    it('reads back channel enable/disable and returns snapshot copies', async () => {
        synth = await createSynth(canyonData);

        expect(synth.setChannelEnabled(4, false)).toBe(true);
        expect(synth.getChannelEnabled(4)).toBe(false);
        expect(synth.isChannelEnabled(4)).toBe(false);
        expect(synth.getPlaybackState().channels[4]).toBe(false);
        expect(synth.getChannelEnabled(0)).toBe(true);

        // Numeric falsy/truish values are accepted like the boolean API.
        expect(synth.setChannelEnabled(9, 0)).toBe(true);
        expect(synth.getChannelEnabled(9)).toBe(false);

        // Mutating a returned snapshot must not mutate internal state.
        const channels = synth.getChannelStates();
        channels[0] = false;
        expect(synth.getChannelEnabled(0)).toBe(true);
        const snapshot = synth.getPlaybackState();
        snapshot.channels[1] = false;
        expect(synth.getChannelEnabled(1)).toBe(true);

        expect(synth.setChannelEnabled(4, true)).toBe(true);
        expect(synth.setChannelEnabled(9, true)).toBe(true);
        expect(synth.getChannelEnabled(4)).toBe(true);
        expect(synth.getChannelEnabled(9)).toBe(true);
    });

    it('exposes all-default channel state before any MIDI is loaded', async () => {
        synth = await createSynth();
        const state = synth.getPlaybackState();
        expect(state.trackCount).toBe(0);
        expect(state.tracks).toEqual([]);
        expect(state.soloTrack).toBeNull();
        expect(state.channels).toHaveLength(16);
        expect(state.channels.every(Boolean)).toBe(true);
    });

    it('exposes the documented alias methods', async () => {
        synth = await createSynth(canyonData);

        expect(synth.getPlaybackControlState().trackCount).toBe(1);
        expect(synth.getTrackOption(0)).toBe(TrackOption.ON);
        expect(synth.isChannelEnabled(0)).toBe(true);
        expect(synth.applyControlState()).toBe(true);

        synth.setTrackOptions(0, TrackOption.SOLO);
        expect(synth.getPlaybackControlState().soloTrack).toBe(0);
        expect(synth.applyControlState()).toBe(true);
    });
});

describe('AdlMidiCore Playback Control State - out-of-range handling', () => {
    let synth;

    afterEach(() => {
        vi.restoreAllMocks();
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    it('returns false for out-of-range track indices without throwing', async () => {
        synth = await createSynth(canyonData);
        const badTracks = [-2, -1, 1, 2, 5, 999];

        for (const bad of badTracks) {
            expect(() => synth.setTrackOptions(bad, TrackOption.ON)).not.toThrow();
            expect(synth.setTrackOptions(bad, TrackOption.ON)).toBe(false);
            expect(synth.setTrackOptions(bad, TrackOption.OFF)).toBe(false);
            expect(synth.setTrackOptions(bad, TrackOption.SOLO)).toBe(false);
        }

        // Failed calls must not disturb the valid track state.
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
    });

    it('returns null from track getters for out-of-range indices', async () => {
        synth = await createSynth(canyonData);

        expect(synth.getTrackOptions(-1)).toBeNull();
        expect(synth.getTrackOptions(1)).toBeNull();
        expect(synth.getTrackOption(42)).toBeNull();
        expect(synth.getTrackState(2)).toBeNull();
        expect(synth.isTrackEnabled(2)).toBeNull();
        expect(synth.isTrackMuted(2)).toBeNull();
    });

    it('returns false for out-of-range channel indices without throwing', async () => {
        synth = await createSynth(canyonData);
        const badChannels = [-2, -1, 16, 17, 100];

        for (const bad of badChannels) {
            expect(() => synth.setChannelEnabled(bad, false)).not.toThrow();
            expect(synth.setChannelEnabled(bad, false)).toBe(false);
            expect(synth.setChannelEnabled(bad, true)).toBe(false);
            expect(synth.getChannelEnabled(bad)).toBeNull();
            expect(synth.isChannelEnabled(bad)).toBeNull();
        }

        // Boundary channels are valid.
        expect(synth.setChannelEnabled(0, false)).toBe(true);
        expect(synth.setChannelEnabled(15, false)).toBe(true);
        expect(synth.getChannelEnabled(0)).toBe(false);
        expect(synth.getChannelEnabled(15)).toBe(false);
        expect(synth.setChannelEnabled(0, true)).toBe(true);
        expect(synth.setChannelEnabled(15, true)).toBe(true);
    });

    it('rejects unsupported option values while keeping legacy option 0 as a no-op', async () => {
        synth = await createSynth(canyonData);

        expect(synth.setTrackOptions(0, 4)).toBe(false);
        expect(synth.setTrackOptions(0, -1)).toBe(false);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);

        // Legacy documented behavior: 0 is a silent no-op success.
        expect(synth.setTrackOptions(0, 0)).toBe(true);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);

        // The interface keeps working after rejected calls.
        expect(synth.setTrackOptions(0, TrackOption.OFF)).toBe(true);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.OFF);
        expect(synth.setTrackOptions(0, TrackOption.ON)).toBe(true);
    });
});

describe('AdlMidiCore Playback Control State - song change reset', () => {
    let synth;

    afterEach(() => {
        vi.restoreAllMocks();
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    it('rebuilds track state from the new track count and clears old solo records', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 })); // engine track count 4
        expect(synth.getTrackCount()).toBe(4);

        synth.setTrackOptions(1, TrackOption.OFF); // user pre-mute
        synth.setTrackOptions(2, TrackOption.SOLO); // active solo
        synth.setChannelEnabled(5, false); // explicit global channel choice

        expect(synth.getPlaybackState().soloTrack).toBe(2);
        expect(synth.getTrackOptions(2)).toBe(TrackOption.SOLO);

        // Load a different song with a different track count (3 engine tracks).
        expect(synth.loadMidi(buildMultiTrackMidi({ noteCount: 2 }))).toBe(true);

        expect(synth.getTrackCount()).toBe(3);
        const state = synth.getPlaybackState();
        expect(state.trackCount).toBe(3);
        expect(state.soloTrack).toBeNull(); // old solo record cleared
        expect(state.tracks).toHaveLength(3);
        expect(state.tracks.every((track) =>
            track.option === TrackOption.ON
            && track.enabled === true
            && track.solo === false
            && track.effectiveMuted === false)).toBe(true);

        // Index 2 is valid in the new song and back to default ON.
        expect(synth.getTrackOptions(2)).toBe(TrackOption.ON);
        // The old song's extra track index no longer exists.
        expect(synth.getTrackOptions(3)).toBeNull();
        expect(synth.getTrackState(3)).toBeNull();

        // Channels are a fixed global domain: the explicit choice keeps its
        // semantics and is re-applied to the new player context.
        expect(synth.getChannelEnabled(5)).toBe(false);
        expect(synth.getPlaybackState().channels[5]).toBe(false);
    });

    it('clears multi-track solo when loading canyon.mid (single track)', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));
        synth.setTrackOptions(3, TrackOption.SOLO);
        expect(synth.getPlaybackState().soloTrack).toBe(3);

        expect(synth.loadMidi(canyonData)).toBe(true);

        expect(synth.getTrackCount()).toBe(1);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackOptions(1)).toBeNull();
        expect(synth.getTrackOptions(3)).toBeNull();
    });

    it('resets prior mute/solo when reloading canyon.mid', async () => {
        synth = await createSynth(canyonData);

        expect(synth.setTrackOptions(0, TrackOption.OFF)).toBe(true);
        expect(synth.setTrackOptions(0, TrackOption.SOLO)).toBe(true);
        expect(synth.getPlaybackState().soloTrack).toBe(0);
        expect(synth.getTrackOptions(0)).toBe(TrackOption.SOLO);

        expect(synth.loadMidi(canyonData)).toBe(true);

        expect(synth.getTrackCount()).toBe(1);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackState(0)).toMatchObject({ enabled: true, solo: false, effectiveMuted: false });
    });

    it('keeps channel state consistent across repeated loads with default-all-true semantics', async () => {
        synth = await createSynth(canyonData);
        synth.setChannelEnabled(10, false); // percussion-ish channel
        synth.setChannelEnabled(0, false);

        synth.loadMidi(buildMultiTrackMidi({ noteCount: 2 }));
        expect(synth.getChannelEnabled(10)).toBe(false);
        expect(synth.getChannelEnabled(0)).toBe(false);
        expect(synth.getChannelEnabled(1)).toBe(true);

        synth.loadMidi(canyonData);
        expect(synth.getChannelEnabled(10)).toBe(false);
        expect(synth.getChannelEnabled(0)).toBe(false);
        expect(synth.getChannelStates()).toHaveLength(16);
    });
});

describe('AdlMidiCore Playback Control State - solo semantics and restore', () => {
    let synth;

    afterEach(() => {
        vi.restoreAllMocks();
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    it('solos one track and restores every track original preference on cancel', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 })); // indices 0..3

        // Pre-existing user mute on track 1.
        expect(synth.setTrackOptions(1, TrackOption.OFF)).toBe(true);
        expect(synth.getTrackOptions(1)).toBe(TrackOption.OFF);

        // Solo track 2.
        expect(synth.setTrackOptions(2, TrackOption.SOLO)).toBe(true);
        expect(synth.getTrackOptions(2)).toBe(TrackOption.SOLO);
        expect(synth.getPlaybackState().soloTrack).toBe(2);

        // Queryable logical options: the solo track reads SOLO; the pre-mute
        // track keeps its OWN preference (OFF); untouched tracks read ON.
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackOptions(1)).toBe(TrackOption.OFF);
        expect(synth.getTrackOptions(3)).toBe(TrackOption.ON);

        // Effective muting matches libADLMIDI solo semantics: only track 2 audible.
        expect(synth.isTrackEnabled(2)).toBe(true);
        expect(synth.isTrackMuted(0)).toBe(true);
        expect(synth.isTrackMuted(1)).toBe(true);
        expect(synth.isTrackMuted(3)).toBe(true);

        // Cancel solo the same way the existing API does: ON on the solo track.
        expect(synth.setTrackOptions(2, TrackOption.ON)).toBe(true);

        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getTrackOptions(2)).toBe(TrackOption.ON);
        // The pre-solo mute on track 1 is restored, not lost.
        expect(synth.getTrackOptions(1)).toBe(TrackOption.OFF);
        expect(synth.isTrackMuted(1)).toBe(true);
        // All other tracks return to their enabled state.
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
        expect(synth.getTrackOptions(3)).toBe(TrackOption.ON);

        expect(synth.getPlaybackState().tracks.map((t) => t.option))
            .toEqual([TrackOption.ON, TrackOption.OFF, TrackOption.ON, TrackOption.ON]);
    });

    it('restores multiple pre-existing mutes after solo cancel', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));

        synth.setTrackOptions(0, TrackOption.OFF);
        synth.setTrackOptions(3, TrackOption.OFF);
        synth.setTrackOptions(2, TrackOption.SOLO);
        expect(synth.getPlaybackState().tracks.map((t) => t.option))
            .toEqual([TrackOption.OFF, TrackOption.ON, TrackOption.SOLO, TrackOption.OFF]);

        synth.setTrackOptions(2, TrackOption.ON);

        expect(synth.getPlaybackState().tracks.map((t) => t.option))
            .toEqual([TrackOption.OFF, TrackOption.ON, TrackOption.ON, TrackOption.OFF]);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
    });

    it('moves solo to another track and releases the previous solo', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));

        synth.setTrackOptions(2, TrackOption.SOLO);
        synth.setTrackOptions(3, TrackOption.SOLO);

        expect(synth.getPlaybackState().soloTrack).toBe(3);
        expect(synth.getTrackOptions(2)).toBe(TrackOption.ON);
        expect(synth.getTrackOptions(3)).toBe(TrackOption.SOLO);
        expect(synth.isTrackEnabled(2)).toBe(false); // soloed-out by the new solo
        expect(synth.isTrackEnabled(3)).toBe(true);

        synth.setTrackOptions(3, TrackOption.ON);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getPlaybackState().tracks.map((t) => t.option))
            .toEqual([TrackOption.ON, TrackOption.ON, TrackOption.ON, TrackOption.ON]);
    });

    it('ends solo when the soloed track is muted directly', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));

        synth.setTrackOptions(2, TrackOption.SOLO);
        expect(synth.setTrackOptions(2, TrackOption.OFF)).toBe(true);

        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getTrackOptions(2)).toBe(TrackOption.OFF);
        expect(synth.isTrackMuted(2)).toBe(true);
    });

    it('applyPlaybackState is idempotent and resetPlaybackState restores defaults', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));

        synth.setTrackOptions(1, TrackOption.OFF);
        synth.setTrackOptions(2, TrackOption.SOLO);
        synth.setChannelEnabled(3, false);

        expect(synth.applyPlaybackState()).toBe(true);
        expect(synth.applyPlaybackState()).toBe(true);
        // State is unchanged by batch application.
        expect(synth.getPlaybackState().soloTrack).toBe(2);
        expect(synth.getChannelEnabled(3)).toBe(false);

        expect(synth.resetPlaybackState()).toBe(true);
        const state = synth.getPlaybackState();
        expect(state.soloTrack).toBeNull();
        expect(state.tracks.every((t) => t.option === TrackOption.ON)).toBe(true);
        expect(state.channels.every(Boolean)).toBe(true);
    });
});

describe('AdlMidiCore Playback Control State - re-dispatch after position/song changes', () => {
    let synth;

    afterEach(() => {
        vi.restoreAllMocks();
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    function dispatchMaps(trackSpy, channelSpy) {
        const trackOptions = new Map();
        for (const call of trackSpy.mock.calls) {
            trackOptions.set(call[1], call[2]); // (player, track, option)
        }
        const channelStates = new Map();
        for (const call of channelSpy.mock.calls) {
            channelStates.set(call[1], call[2]); // (player, channel, enabled)
        }
        return { trackOptions, channelStates };
    }

    it('applyPlaybackState pushes the resolved effective options for all tracks/channels', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));
        synth.setTrackOptions(1, TrackOption.OFF);
        synth.setTrackOptions(2, TrackOption.SOLO);

        const trackSpy = vi.spyOn(synth.module, '_adl_setTrackOptions');
        const channelSpy = vi.spyOn(synth.module, '_adl_setChannelEnabled');

        expect(synth.applyPlaybackState()).toBe(true);

        expect(trackSpy).toHaveBeenCalledTimes(4);
        expect(channelSpy).toHaveBeenCalledTimes(16);

        const { trackOptions, channelStates } = dispatchMaps(trackSpy, channelSpy);
        // Solo on track 2 is translated to an explicit audible ON; every other
        // track is pushed OFF (including the pre-muted track 1).
        expect(trackOptions.get(0)).toBe(TrackOption.OFF);
        expect(trackOptions.get(1)).toBe(TrackOption.OFF);
        expect(trackOptions.get(2)).toBe(TrackOption.ON);
        expect(trackOptions.get(3)).toBe(TrackOption.OFF);
        for (let channel = 0; channel < 16; channel++) {
            expect(channelStates.get(channel)).toBe(1);
        }
    });

    it('seek re-dispatches the current state and leaves the queryable state intact', async () => {
        synth = await createSynth(buildMultiTrackMidi({ noteCount: 3 }));
        synth.setTrackOptions(1, TrackOption.OFF);
        synth.setTrackOptions(2, TrackOption.SOLO);
        synth.setChannelEnabled(4, false);

        const trackSpy = vi.spyOn(synth.module, '_adl_setTrackOptions');
        const channelSpy = vi.spyOn(synth.module, '_adl_setChannelEnabled');

        expect(synth.seek(0.5)).toBe(true);

        expect(trackSpy).toHaveBeenCalledTimes(4);
        expect(channelSpy).toHaveBeenCalledTimes(16);
        const { trackOptions, channelStates } = dispatchMaps(trackSpy, channelSpy);
        expect(trackOptions.get(2)).toBe(TrackOption.ON);
        expect(trackOptions.get(0)).toBe(TrackOption.OFF);
        expect(trackOptions.get(1)).toBe(TrackOption.OFF);
        expect(trackOptions.get(3)).toBe(TrackOption.OFF);
        expect(channelStates.get(4)).toBe(0);

        // JS state remains the source of truth after the jump.
        expect(synth.getPlaybackState().soloTrack).toBe(2);
        expect(synth.getTrackOptions(2)).toBe(TrackOption.SOLO);
        expect(synth.getChannelEnabled(4)).toBe(false);
        expect(synth.position).toBeGreaterThanOrEqual(0);
    });

    it('rewind re-dispatches the current state', async () => {
        synth = await createSynth(canyonData);
        synth.setTrackOptions(0, TrackOption.OFF);
        synth.setChannelEnabled(0, false);

        const trackSpy = vi.spyOn(synth.module, '_adl_setTrackOptions');
        const channelSpy = vi.spyOn(synth.module, '_adl_setChannelEnabled');

        expect(synth.rewind()).toBe(true);

        expect(trackSpy).toHaveBeenCalledTimes(1);
        expect(channelSpy).toHaveBeenCalledTimes(16);
        const { trackOptions, channelStates } = dispatchMaps(trackSpy, channelSpy);
        expect(trackOptions.get(0)).toBe(TrackOption.OFF);
        expect(channelStates.get(0)).toBe(0);
        expect(synth.position).toBe(0);
    });

    it('selectSongNum rebuilds and re-dispatches state without throwing on canyon', async () => {
        synth = await createSynth(canyonData);
        synth.setTrackOptions(0, TrackOption.SOLO);

        const trackSpy = vi.spyOn(synth.module, '_adl_setTrackOptions');
        const channelSpy = vi.spyOn(synth.module, '_adl_setChannelEnabled');

        expect(() => synth.selectSongNum(0)).not.toThrow();

        // The switch path rebuilds defaults for the song and batch-applies.
        expect(trackSpy).toHaveBeenCalledTimes(1);
        expect(channelSpy).toHaveBeenCalledTimes(16);
        expect(synth.getPlaybackState().soloTrack).toBeNull();
        expect(synth.getTrackOptions(0)).toBe(TrackOption.ON);
    });
});

describe('AdlMidiCore Playback Control State - audio integration with canyon.mid', () => {
    let synth;

    afterEach(() => {
        if (synth) {
            synth.close();
            synth = null;
        }
    });

    it('silences canyon audio when the only track is OFF and restores it on ON', async () => {
        // Configure the mute before the first render so no voices from an
        // earlier block are still ringing in the OPL chip state.
        synth = await createSynth(canyonData);

        expect(synth.setTrackOptions(0, TrackOption.OFF)).toBe(true);
        synth.rewind(); // re-dispatches the mute after the position jump
        const muted = audioMetrics(synth.play(8192));
        expect(muted.peak).toBeLessThan(0.005);
        expect(muted.rms).toBeLessThan(0.0001);

        expect(synth.setTrackOptions(0, TrackOption.ON)).toBe(true);
        synth.rewind();
        const restored = audioMetrics(synth.play(8192));
        expect(restored.peak).toBeGreaterThan(0.02);
        expect(restored.rms).toBeGreaterThan(0.001);
    });

    it('keeps the track muted across a seek thanks to re-dispatch, against an enabled reference', async () => {
        // Enabled reference at the same position on an independent instance.
        const reference = await createSynth(canyonData);
        try {
            reference.seek(1.0);
            const enabledAtSeek = audioMetrics(reference.play(44100));
            expect(enabledAtSeek.rms).toBeGreaterThan(0.001);

            // Muted instance: the mute is set before the jump; seek() must
            // batch-apply the cached state again after repositioning.
            synth = await createSynth(canyonData);
            expect(synth.setTrackOptions(0, TrackOption.OFF)).toBe(true);
            expect(synth.seek(1.0)).toBe(true);

            const mutedAtSeek = audioMetrics(synth.play(44100));
            expect(mutedAtSeek.peak).toBeLessThan(0.005);
            expect(mutedAtSeek.rms).toBeLessThan(0.0001);
        } finally {
            reference.close();
        }
    });
});
