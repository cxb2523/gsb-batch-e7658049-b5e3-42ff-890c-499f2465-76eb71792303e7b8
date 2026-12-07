/**
 * @fileoverview Lifecycle tests for Web Audio channel binding:
 * singleton AudioContext, per-element source/gain reuse, track switching,
 * node release on stop/clear/end, config disable/enable re-chaining, and
 * graceful degradation to HTMLAudioElement.volume.
 */

import {
  queueAudio,
  stopCurrentAudioInChannel,
  stopAllAudioInChannel,
  stopAllAudio
} from '../src/core';
import { audioChannels } from '../src/info';
import {
  setChannelVolume,
  setGlobalVolume,
  setVolumeDucking,
  clearVolumeDucking,
  initializeWebAudioForAudio
} from '../src/volume';
import { setWebAudioConfig, resetWebAudioState, getAudioContext } from '../src/web-audio';
import { WebAudioNodeSet } from '../src/types';
import { MockAudioElement, toMockAudioElement, waitForAudioEvents } from './setup';

/* ------------------------------------------------------------------ */
/* Mock Web Audio graph                                                */
/* ------------------------------------------------------------------ */

interface MockAudioParam {
  value: number;
  cancelScheduledValues: jest.Mock;
  setValueAtTime: jest.Mock;
  linearRampToValueAtTime: jest.Mock;
}

interface MockAudioNode {
  connect: jest.Mock;
  disconnect: jest.Mock;
}

interface MockGainNode extends MockAudioNode {
  context: MockAudioContext;
  gain: MockAudioParam;
}

type MockSourceNode = MockAudioNode;

interface MockAudioContext {
  state: string;
  currentTime: number;
  destination: { readonly kind: 'destination' };
  resume: jest.Mock;
  close: jest.Mock;
  createGain: jest.Mock;
  createMediaElementSource: jest.Mock;
}

interface MockNodeSet {
  gainNode: MockGainNode;
  sourceNode: MockSourceNode;
}

interface CreateContextOptions {
  state?: string;
  resumeImpl?: () => Promise<void> | void;
  createSourceImpl?: (audio: unknown) => MockSourceNode;
}

/**
 * Builds a fresh mock AudioContext whose factory methods return distinct mock
 * nodes (mirroring a real graph where every create* call yields a new node).
 */
const createMockAudioContext = (options: CreateContextOptions = {}): MockAudioContext => {
  const ctx: MockAudioContext = {
    state: options.state ?? 'running',
    currentTime: 0,
    destination: { kind: 'destination' },
    resume: jest.fn(async () => {
      if (options.resumeImpl) {
        await options.resumeImpl();
      } else {
        ctx.state = 'running';
      }
    }),
    close: jest.fn(async () => {
      ctx.state = 'closed';
    }),
    createGain: jest.fn((): MockGainNode => {
      const gainNode: MockGainNode = {
        connect: jest.fn(),
        disconnect: jest.fn(),
        context: ctx,
        gain: {
          value: 1,
          cancelScheduledValues: jest.fn(),
          setValueAtTime: jest.fn(),
          linearRampToValueAtTime: jest.fn()
        }
      };
      return gainNode;
    }),
    createMediaElementSource: jest.fn((audio: unknown): MockSourceNode => {
      if (options.createSourceImpl) {
        return options.createSourceImpl(audio);
      }
      const sourceNode: MockSourceNode = {
        connect: jest.fn(),
        disconnect: jest.fn()
      };
      return sourceNode;
    })
  };
  return ctx;
};

const asNodeSet = (nodes: WebAudioNodeSet | undefined): MockNodeSet | undefined =>
  nodes as unknown as MockNodeSet | undefined;

const getBinding = (channelNumber: number, audio: HTMLAudioElement): MockNodeSet => {
  const nodes = audioChannels[channelNumber]?.webAudioNodes?.get(audio);
  if (!nodes) {
    throw new Error(`Expected Web Audio binding for audio on channel ${channelNumber}`);
  }
  return asNodeSet(nodes)!;
};

/* ------------------------------------------------------------------ */
/* Suite setup                                                         */
/* ------------------------------------------------------------------ */

describe('Web Audio channel binding lifecycle', () => {
  let ctx: MockAudioContext;
  let audioContextCtor: jest.Mock;
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(async () => {
    // Clear module-level singleton/cache first (drops the previous test context).
    resetWebAudioState();
    audioChannels.length = 0;
    clearVolumeDucking();
    await setGlobalVolume(1);

    ctx = createMockAudioContext();
    audioContextCtor = jest.fn(() => ctx as unknown as AudioContext);
    (globalThis as unknown as { AudioContext: unknown }).AudioContext = audioContextCtor;
    (window as unknown as { AudioContext: unknown }).AudioContext = audioContextCtor;

    // Force the Web Audio path regardless of the jsdom user agent.
    setWebAudioConfig({
      autoDetectIOS: true,
      enabled: true,
      forceWebAudio: true
    });

    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    jest.restoreAllMocks();
  });

  describe('Singleton AudioContext and binding reuse', () => {
    it('creates one shared AudioContext for all channels', async () => {
      await queueAudio('one.mp3', 0);
      await queueAudio('two.mp3', 1);

      expect(audioContextCtor).toHaveBeenCalledTimes(1);
      expect(getAudioContext()).toBe(ctx as unknown as AudioContext);
      expect(audioContextCtor).toHaveBeenCalledTimes(1);

      expect(audioChannels[0].webAudioContext).toBe(ctx);
      expect(audioChannels[1].webAudioContext).toBe(ctx);
    });

    it('reuses one source/gain group per element on repeated acquisition', async () => {
      await queueAudio('repeat.mp3', 0);
      const audio = audioChannels[0].queue[0];

      const countSourceCallsFor = (): number =>
        ctx.createMediaElementSource.mock.calls.filter((call) => call[0] === audio).length;

      const first = getBinding(0, audio);
      expect(countSourceCallsFor()).toBe(1);
      expect(ctx.createGain).toHaveBeenCalledTimes(1);

      // Repeated initialization (e.g. another volume call path) must not rebuild.
      await initializeWebAudioForAudio(audio, 0);
      await initializeWebAudioForAudio(audio, 0);

      const second = getBinding(0, audio);
      expect(second).toBe(first);
      expect(second.sourceNode).toBe(first.sourceNode);
      expect(second.gainNode).toBe(first.gainNode);
      expect(countSourceCallsFor()).toBe(1);
      expect(ctx.createGain).toHaveBeenCalledTimes(1);
    });

    it('reuses the cached group after a binding was released and re-acquired', async () => {
      await queueAudio('reuse-after-release.mp3', 0);
      const audio = audioChannels[0].queue[0];
      const first = getBinding(0, audio);

      // Stop path releases the channel binding (disconnect + map removal).
      const { cleanupWebAudioForAudio } = await import('../src/volume');
      cleanupWebAudioForAudio(audio, 0);
      expect(audioChannels[0].webAudioNodes?.has(audio)).toBe(false);
      expect(first.sourceNode.disconnect).toHaveBeenCalled();
      expect(first.gainNode.disconnect).toHaveBeenCalled();

      // Re-acquiring the same element must reuse the original group and must
      // never call createMediaElementSource a second time.
      await initializeWebAudioForAudio(audio, 0);
      const rebound = getBinding(0, audio);
      expect(rebound).toBe(first);
      expect(ctx.createMediaElementSource.mock.calls.filter((c) => c[0] === audio)).toHaveLength(1);
      // The chain is re-connected through the same nodes.
      expect(first.sourceNode.connect).toHaveBeenCalledWith(first.gainNode);
      expect(first.gainNode.connect).toHaveBeenCalledWith(ctx.destination);
    });
  });

  describe('Volume routing through the channel gain node', () => {
    it('routes channel/global volume to each gain without cross-talk', async () => {
      await queueAudio('music.mp3', 0);
      await queueAudio('sfx.mp3', 1);

      const audio0 = audioChannels[0].queue[0];
      const audio1 = audioChannels[1].queue[0];
      const gain0 = getBinding(0, audio0).gainNode.gain;
      const gain1 = getBinding(1, audio1).gainNode.gain;

      await setChannelVolume(0, 0.5);
      expect(gain0.value).toBeCloseTo(0.5, 5);
      expect(gain1.value).toBeCloseTo(1, 5); // channel 1 untouched

      await setChannelVolume(1, 0.8);
      expect(gain1.value).toBeCloseTo(0.8, 5);
      expect(gain0.value).toBeCloseTo(0.5, 5); // channel 0 untouched

      // Global volume multiplies every channel's final gain through its own node.
      await setGlobalVolume(0.5);
      expect(gain0.value).toBeCloseTo(0.25, 5); // 0.5 channel * 0.5 global
      expect(gain1.value).toBeCloseTo(0.4, 5); // 0.8 channel * 0.5 global
    });

    it('routes ducking gain through channel nodes and restores on priority end', async () => {
      setVolumeDucking({
        priorityChannel: 0,
        priorityVolume: 1,
        duckingVolume: 0.2,
        duckTransitionDuration: 0,
        restoreTransitionDuration: 0
      });

      // Priority channel starts first.
      await queueAudio('priority.mp3', 0);
      const priorityAudio = audioChannels[0].queue[0];
      const priorityBinding = getBinding(0, priorityAudio);
      expect(priorityBinding.gainNode.gain.value).toBeCloseTo(1, 5);

      // Background channel starts while ducking is already active: its freshly
      // built binding must immediately carry the ducked final gain.
      await queueAudio('background.mp3', 1);
      const backgroundAudio = audioChannels[1].queue[0];
      const backgroundBinding = getBinding(1, backgroundAudio);
      expect(backgroundBinding.gainNode.gain.value).toBeCloseTo(0.2, 5);
      // Element volume stays in sync as the fallback/consistency value.
      expect(backgroundAudio.volume).toBeCloseTo(0.2, 5);

      // Priority track ends naturally: its chain is released and the background
      // channel is restored to its desired volume through its gain node.
      toMockAudioElement(priorityAudio).simulateEnded();
      await waitForAudioEvents(40);

      expect(audioChannels[0].queue).toHaveLength(0);
      expect(audioChannels[0].webAudioNodes?.size ?? 0).toBe(0);
      expect(priorityBinding.sourceNode.disconnect).toHaveBeenCalled();
      expect(priorityBinding.gainNode.disconnect).toHaveBeenCalled();

      expect(backgroundBinding.gainNode.gain.value).toBeCloseTo(1, 5);
      expect(backgroundAudio.volume).toBeCloseTo(1, 5);
      // Background chain was not torn down by the priority ending.
      expect(backgroundBinding.sourceNode.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('Track switching and node release', () => {
    it('stopCurrent releases old chain and routes volume to new binding', async () => {
      await queueAudio('track1.mp3', 0);
      await queueAudio('track2.mp3', 0);

      const oldAudio = audioChannels[0].queue[0];
      const newAudio = audioChannels[0].queue[1];
      const oldBinding = getBinding(0, oldAudio);
      const newBinding = getBinding(0, newAudio);

      await stopCurrentAudioInChannel(0);
      await waitForAudioEvents(20); // let the fire-and-forget next-track playback settle

      expect(audioChannels[0].queue.map((a) => a.src)).toEqual(['track2.mp3']);

      // Old chain disconnected and removed from the channel map.
      expect(audioChannels[0].webAudioNodes?.has(oldAudio)).toBe(false);
      expect(oldBinding.sourceNode.disconnect).toHaveBeenCalled();
      expect(oldBinding.gainNode.disconnect).toHaveBeenCalled();

      // New track's chain remains bound and was never disconnected.
      expect(audioChannels[0].webAudioNodes?.has(newAudio)).toBe(true);
      expect(newBinding.sourceNode.disconnect).not.toHaveBeenCalled();
      expect(newBinding.gainNode.disconnect).not.toHaveBeenCalled();

      // Volume now lands on the NEW track's gain node (not the released one).
      await setChannelVolume(0, 0.3);
      expect(newBinding.gainNode.gain.value).toBeCloseTo(0.3, 5);
      expect(oldBinding.gainNode.gain.value).not.toBeCloseTo(0.3, 5);
    });

    it('releases the ended track chain before playing the next queued track', async () => {
      await queueAudio('first.mp3', 0);
      await queueAudio('second.mp3', 0);

      const firstAudio = audioChannels[0].queue[0];
      const secondAudio = audioChannels[0].queue[1];
      const firstBinding = getBinding(0, firstAudio);
      const secondBinding = getBinding(0, secondAudio);

      toMockAudioElement(firstAudio).simulateEnded();
      await waitForAudioEvents(40);

      expect(audioChannels[0].queue.map((a) => a.src)).toEqual(['second.mp3']);
      expect(audioChannels[0].webAudioNodes?.has(firstAudio)).toBe(false);
      expect(firstBinding.sourceNode.disconnect).toHaveBeenCalled();
      expect(firstBinding.gainNode.disconnect).toHaveBeenCalled();
      expect(audioChannels[0].webAudioNodes?.has(secondAudio)).toBe(true);

      await setChannelVolume(0, 0.45);
      expect(secondBinding.gainNode.gain.value).toBeCloseTo(0.45, 5);
    });

    it('stopAllAudioInChannel releases all bindings, spares other channels', async () => {
      await queueAudio('c0-a.mp3', 0);
      await queueAudio('c0-b.mp3', 0);
      await queueAudio('c1-a.mp3', 1);

      const [c0a, c0b] = audioChannels[0].queue;
      const c1a = audioChannels[1].queue[0];
      const c0BindingA = getBinding(0, c0a);
      const c0BindingB = getBinding(0, c0b);
      const c1Binding = getBinding(1, c1a);

      await stopAllAudioInChannel(0);

      expect(audioChannels[0].queue).toHaveLength(0);
      expect(audioChannels[0].webAudioNodes?.size ?? 0).toBe(0);
      expect(c0BindingA.sourceNode.disconnect).toHaveBeenCalled();
      expect(c0BindingA.gainNode.disconnect).toHaveBeenCalled();
      expect(c0BindingB.sourceNode.disconnect).toHaveBeenCalled();
      expect(c0BindingB.gainNode.disconnect).toHaveBeenCalled();

      // Channel 1 and its nodes are completely unaffected.
      expect(audioChannels[1].queue).toHaveLength(1);
      expect(audioChannels[1].webAudioNodes?.has(c1a)).toBe(true);
      expect(c1Binding.sourceNode.disconnect).not.toHaveBeenCalled();
      expect(c1Binding.gainNode.disconnect).not.toHaveBeenCalled();

      await setChannelVolume(1, 0.6);
      expect(c1Binding.gainNode.gain.value).toBeCloseTo(0.6, 5);
    });

    it('stopAllAudio releases node bindings across all channels', async () => {
      await queueAudio('a.mp3', 0);
      await queueAudio('b.mp3', 1);
      await queueAudio('c.mp3', 2);

      const bindings = [0, 1, 2].map((channelNumber) =>
        getBinding(channelNumber, audioChannels[channelNumber].queue[0])
      );

      await stopAllAudio();

      expect(audioChannels.every((channel) => channel.queue.length === 0)).toBe(true);
      bindings.forEach((binding) => {
        expect(binding.sourceNode.disconnect).toHaveBeenCalled();
        expect(binding.gainNode.disconnect).toHaveBeenCalled();
      });
    });
  });

  describe('Configuration disable / re-enable', () => {
    it('disable restores element volume/releases nodes; enable re-chains', async () => {
      await queueAudio('song.mp3', 0);
      await queueAudio('jingle.mp3', 1);

      const audio0 = audioChannels[0].queue[0];
      const audio1 = audioChannels[1].queue[0];
      const binding0 = getBinding(0, audio0);
      const binding1 = getBinding(1, audio1);

      await setChannelVolume(0, 0.4);
      await setChannelVolume(1, 0.8);
      await setGlobalVolume(0.5);

      // Final gains: 0.4*0.5=0.2 and 0.8*0.5=0.4.
      expect(binding0.gainNode.gain.value).toBeCloseTo(0.2, 5);
      expect(binding1.gainNode.gain.value).toBeCloseTo(0.4, 5);

      // --- Disable: synchronous teardown through the config listener --------
      setWebAudioConfig({ enabled: false });

      expect(audioChannels[0].webAudioContext).toBeUndefined();
      expect(audioChannels[1].webAudioContext).toBeUndefined();
      expect(audioChannels[0].webAudioNodes?.size ?? 0).toBe(0);
      expect(audioChannels[1].webAudioNodes?.size ?? 0).toBe(0);

      expect(binding0.sourceNode.disconnect).toHaveBeenCalled();
      expect(binding0.gainNode.disconnect).toHaveBeenCalled();
      expect(binding1.sourceNode.disconnect).toHaveBeenCalled();
      expect(binding1.gainNode.disconnect).toHaveBeenCalled();

      // Element volume fallback restored at the last effective gain.
      expect(audio0.volume).toBeCloseTo(0.2, 5);
      expect(audio1.volume).toBeCloseTo(0.4, 5);

      const sourceCallCountAfterDisable = ctx.createMediaElementSource.mock.calls.length;
      expect(sourceCallCountAfterDisable).toBe(2);
      expect(audioContextCtor).toHaveBeenCalledTimes(1);

      // Volume changes while disabled go through audio.volume only.
      await setChannelVolume(0, 0.7);
      expect(audio0.volume).toBeCloseTo(0.35, 5); // 0.7 * global 0.5
      expect(audioContextCtor).toHaveBeenCalledTimes(1);
      expect(ctx.createMediaElementSource.mock.calls.length).toBe(sourceCallCountAfterDisable);

      // --- Re-enable: listener re-arms existing queues asynchronously --------
      setWebAudioConfig({ enabled: true });
      await waitForAudioEvents(40);

      // The singleton context and per-element source nodes are reused.
      expect(audioContextCtor).toHaveBeenCalledTimes(1);
      expect(ctx.createMediaElementSource.mock.calls.length).toBe(sourceCallCountAfterDisable);
      expect(audioChannels[0].webAudioContext).toBe(ctx);
      expect(audioChannels[1].webAudioContext).toBe(ctx);

      const rebound0 = getBinding(0, audio0);
      const rebound1 = getBinding(1, audio1);
      expect(rebound0).toBe(binding0); // same source/gain group reused
      expect(rebound1).toBe(binding1);

      // Chains were re-connected through the same nodes.
      expect(binding0.sourceNode.connect).toHaveBeenCalledWith(binding0.gainNode);
      expect(binding0.gainNode.connect).toHaveBeenCalledWith(ctx.destination);
      expect(binding1.sourceNode.connect).toHaveBeenCalledWith(binding1.gainNode);

      // Gain re-synced to current channel volume (0.7) * global (0.5) = 0.35.
      expect(binding0.gainNode.gain.value).toBeCloseTo(0.35, 5);
      expect(binding1.gainNode.gain.value).toBeCloseTo(0.4, 5);

      // Gain control is authoritative again after re-enabling.
      await setChannelVolume(0, 0.2);
      expect(binding0.gainNode.gain.value).toBeCloseTo(0.1, 5); // 0.2 * 0.5
      expect(audio0.volume).toBeCloseTo(0.35, 5); // fallback value untouched by gain path
    });

    it('toggling config on empty channels does not throw', () => {
      expect(() => setWebAudioConfig({ enabled: false })).not.toThrow();
      expect(() => setWebAudioConfig({ enabled: true })).not.toThrow();
      expect(getAudioContext()).toBe(ctx as unknown as AudioContext);
    });
  });

  describe('Graceful degradation', () => {
    it('falls back to element volume when AudioContext creation throws', async () => {
      resetWebAudioState();
      const throwingCtor = jest.fn(() => {
        throw new Error('AudioContext unavailable');
      });
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = throwingCtor;
      (window as unknown as { AudioContext: unknown }).AudioContext = throwingCtor;

      await expect(queueAudio('broken-context.mp3', 0)).resolves.not.toThrow();

      const audio = audioChannels[0].queue[0];
      expect(audioChannels[0].webAudioContext).toBeUndefined();
      expect(throwingCtor).toHaveBeenCalled();

      await setChannelVolume(0, 0.6);
      expect(audio.volume).toBeCloseTo(0.6, 5);
    });

    it('falls back to element volume when resuming a suspended context fails', async () => {
      resetWebAudioState();
      const suspendedCtx = createMockAudioContext({
        state: 'suspended',
        resumeImpl: () => {
          throw new Error('autoplay policy blocked resume');
        }
      });
      const suspendedCtor = jest.fn(() => suspendedCtx as unknown as AudioContext);
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = suspendedCtor;
      (window as unknown as { AudioContext: unknown }).AudioContext = suspendedCtor;

      await queueAudio('blocked-resume.mp3', 0);

      expect(suspendedCtx.resume).toHaveBeenCalled();
      expect(audioChannels[0].webAudioContext).toBeUndefined();

      const audio = audioChannels[0].queue[0];
      await setChannelVolume(0, 0.5);
      expect(audio.volume).toBeCloseTo(0.5, 5);
    });

    it('resumes a suspended context before playback and then uses the gain node', async () => {
      resetWebAudioState();
      const suspendedCtx = createMockAudioContext({
        state: 'suspended',
        resumeImpl: async () => {
          suspendedCtx.state = 'running';
        }
      });
      const suspendedCtor = jest.fn(() => suspendedCtx as unknown as AudioContext);
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = suspendedCtor;
      (window as unknown as { AudioContext: unknown }).AudioContext = suspendedCtor;

      await queueAudio('resumed.mp3', 0);

      expect(suspendedCtx.resume).toHaveBeenCalled();
      expect(audioChannels[0].webAudioContext).toBe(suspendedCtx);

      const audio = audioChannels[0].queue[0];
      const binding = getBinding(0, audio);
      expect(binding.sourceNode).toBeDefined();

      await setChannelVolume(0, 0.9);
      expect(binding.gainNode.gain.value).toBeCloseTo(0.9, 5);
    });

    it('falls back to element volume when createMediaElementSource fails', async () => {
      ctx.createMediaElementSource.mockImplementation(() => {
        throw new Error('MediaElementSource failed');
      });

      await expect(queueAudio('no-source.mp3', 0)).resolves.not.toThrow();

      const audio = audioChannels[0].queue[0];
      expect(audioChannels[0].webAudioNodes?.has(audio)).toBe(false);

      await setChannelVolume(0, 0.55);
      expect(audio.volume).toBeCloseTo(0.55, 5);
    });
  });

  describe('Test double sanity', () => {
    it('uses the shared MockAudioElement harness for queued elements', async () => {
      await queueAudio('harness.mp3', 0);
      const audio = audioChannels[0].queue[0];
      expect(audio).toBeInstanceOf(MockAudioElement);
      expect(typeof (audio as unknown as MockAudioElement).simulateEnded).toBe('function');
    });
  });
});
