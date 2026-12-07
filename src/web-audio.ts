/**
 * @fileoverview Web Audio API support for enhanced volume control on iOS and other platforms
 */

import { WebAudioConfig, WebAudioSupport, WebAudioNodeSet } from './types';

/**
 * Global Web Audio API configuration
 */
let webAudioConfig: WebAudioConfig = {
  autoDetectIOS: true,
  enabled: true,
  forceWebAudio: false
};

/**
 * The single shared AudioContext instance for the whole library.
 * It is created lazily on the first need and reused by every channel so that
 * repeated playback / channel switches never accumulate AudioContexts.
 */
let sharedAudioContext: AudioContext | null = null;

/**
 * Canonical cache of the one source/gain node group ever created for an audio
 * element. A MediaElementAudioSourceNode can only be created once per element
 * (browsers throw on a second `createMediaElementSource` call), so repeated
 * acquisition for the same element must reuse this group. The keys are weak so
 * entries never keep discarded audio elements (and their nodes) alive.
 */
let elementNodeCache: WeakMap<object, WebAudioNodeSet> = new WeakMap();

/**
 * Listener notified whenever the Web Audio configuration changes.
 * The volume layer registers a listener to tear down / re-arm channel chains
 * when `enabled` toggles. Keeping the listener registry here avoids a circular
 * import between `web-audio` and `volume`.
 */
export type WebAudioConfigChangeListener = (
  config: WebAudioConfig,
  previousConfig: WebAudioConfig
) => void;

const configChangeListeners: Set<WebAudioConfigChangeListener> = new Set();

/**
 * Subscribes to Web Audio configuration changes.
 * @param listener - Called with the new and previous configuration after a change
 * @returns Unsubscribe function
 * @internal
 */
export const onWebAudioConfigChange = (listener: WebAudioConfigChangeListener): (() => void) => {
  configChangeListeners.add(listener);
  return () => {
    configChangeListeners.delete(listener);
  };
};

/**
 * Resets all process-wide Web Audio runtime state (shared context and the
 * per-element node cache). This is primarily intended for test isolation and
 * for full library teardown; normal playback never needs to call it.
 *
 * Note: disconnected node groups cached per element are dropped, so the next
 * acquisition for a given element would call `createMediaElementSource` again.
 * Production lifecycle code releases channels through the volume layer instead,
 * which keeps the per-element cache for the lifetime of the element.
 * @internal
 */
export const resetWebAudioState = (): void => {
  if (sharedAudioContext) {
    try {
      void sharedAudioContext.close();
    } catch {
      // Ignore close errors (e.g. already closed in tests)
    }
  }
  sharedAudioContext = null;
  elementNodeCache = new WeakMap();
};

/**
 * Detects if the current device is iOS
 * @returns True if the device is iOS, false otherwise
 * @example
 * ```typescript
 * if (isIOSDevice()) {
 *   console.log('Running on iOS device');
 * }
 * ```
 */
export const isIOSDevice = (): boolean => {
  if (typeof navigator === 'undefined') return false;

  // Modern approach using User-Agent Client Hints API
  const navWithUA = navigator as unknown as { userAgentData?: { platform: string } };
  if ('userAgentData' in navigator && navWithUA.userAgentData) {
    return navWithUA.userAgentData.platform === 'iOS';
  }

  // Fallback to userAgent string parsing
  const userAgent = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(userAgent);

  // Additional check for modern iPads that report as Mac
  const isMacWithTouch =
    /Macintosh/.test(userAgent) && 'maxTouchPoints' in navigator && navigator.maxTouchPoints > 1;

  return isIOS || isMacWithTouch;
};

/**
 * Checks if Web Audio API is available in the current environment
 * @returns True if Web Audio API is supported, false otherwise
 * @example
 * ```typescript
 * if (isWebAudioSupported()) {
 *   console.log('Web Audio API is available');
 * }
 * ```
 */
export const isWebAudioSupported = (): boolean => {
  if (typeof window === 'undefined') {
    // In Node.js environment (tests), check if Web Audio API globals are available
    const globalThis = global as unknown as {
      AudioContext?: unknown;
      webkitAudioContext?: unknown;
    };
    return (
      typeof globalThis.AudioContext !== 'undefined' ||
      typeof globalThis.webkitAudioContext !== 'undefined'
    );
  }
  const windowWithWebkit = window as unknown as { webkitAudioContext?: unknown };
  return (
    typeof AudioContext !== 'undefined' ||
    typeof windowWithWebkit.webkitAudioContext !== 'undefined'
  );
};

/**
 * Determines if Web Audio API should be used based on configuration and device detection
 * @returns True if Web Audio API should be used, false otherwise
 * @example
 * ```typescript
 * if (shouldUseWebAudio()) {
 *   // Use Web Audio API for volume control
 * }
 * ```
 */
export const shouldUseWebAudio = (): boolean => {
  if (!webAudioConfig.enabled) return false;
  if (!isWebAudioSupported()) return false;
  if (webAudioConfig.forceWebAudio) return true;
  if (webAudioConfig.autoDetectIOS && isIOSDevice()) return true;
  return false;
};

/**
 * Gets information about Web Audio API support and usage
 * @returns Object containing Web Audio API support information
 * @example
 * ```typescript
 * const support = getWebAudioSupport();
 * console.log(`Using Web Audio: ${support.usingWebAudio}`);
 * console.log(`Reason: ${support.reason}`);
 * ```
 */
export const getWebAudioSupport = (): WebAudioSupport => {
  const available = isWebAudioSupported();
  const isIOS = isIOSDevice();
  const usingWebAudio = shouldUseWebAudio();

  let reason = '';
  if (!webAudioConfig.enabled) {
    reason = 'Web Audio API disabled in configuration';
  } else if (!available) {
    reason = 'Web Audio API not supported in this environment';
  } else if (webAudioConfig.forceWebAudio) {
    reason = 'Web Audio API forced via configuration';
  } else if (isIOS && webAudioConfig.autoDetectIOS) {
    reason = 'iOS device detected - using Web Audio API for volume control';
  } else {
    reason = 'Using standard HTMLAudioElement volume control';
  }

  return {
    available,
    isIOS,
    reason,
    usingWebAudio
  };
};

/**
 * Configures Web Audio API usage
 * @param config - Configuration options for Web Audio API
 * @example
 * ```typescript
 * // Force Web Audio API usage on all devices
 * setWebAudioConfig({ forceWebAudio: true });
 *
 * // Disable Web Audio API entirely
 * setWebAudioConfig({ enabled: false });
 * ```
 */
export const setWebAudioConfig = (config: Partial<WebAudioConfig>): void => {
  const previousConfig: WebAudioConfig = { ...webAudioConfig };
  webAudioConfig = { ...webAudioConfig, ...config };

  // Notify lifecycle listeners (the volume layer uses this to release or
  // re-build channel chains when Web Audio is enabled/disabled).
  if (config.enabled !== undefined && config.enabled !== previousConfig.enabled) {
    configChangeListeners.forEach((listener) => {
      try {
        listener({ ...webAudioConfig }, previousConfig);
      } catch (error) {
        // A failing listener must not break configuration updates
        // eslint-disable-next-line no-console
        console.error('Web Audio config change listener failed:', error);
      }
    });
  }
};

/**
 * Gets the current Web Audio API configuration
 * @returns Current Web Audio API configuration
 * @example
 * ```typescript
 * const config = getWebAudioConfig();
 * console.log(`Web Audio enabled: ${config.enabled}`);
 * ```
 */
export const getWebAudioConfig = (): WebAudioConfig => {
  return { ...webAudioConfig };
};

/**
 * Gets the shared AudioContext, creating the single library instance on first
 * need. Every channel and every audio element reuses this same context, which
 * prevents AudioContext accumulation across channel switches and replays.
 *
 * @returns The shared AudioContext instance or null if Web Audio is unsupported
 *          or context creation fails (callers must fall back to
 *          `HTMLAudioElement.volume` in that case)
 * @example
 * ```typescript
 * const context = getAudioContext();
 * if (context) {
 *   console.log('Shared Audio context state:', context.state);
 * }
 * ```
 */
export const getAudioContext = (): AudioContext | null => {
  // Reuse the single shared instance for the lifetime of the library.
  if (sharedAudioContext) {
    return sharedAudioContext;
  }

  if (!isWebAudioSupported()) return null;

  try {
    const globalScope = globalThis as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const windowScope =
      typeof window !== 'undefined'
        ? (window as unknown as {
            AudioContext?: typeof AudioContext;
            webkitAudioContext?: typeof AudioContext;
          })
        : undefined;

    // Use standard AudioContext with webkit prefix fallback (older Safari/iOS)
    const AudioContextClass: typeof AudioContext | undefined =
      windowScope?.AudioContext ??
      windowScope?.webkitAudioContext ??
      globalScope.AudioContext ??
      globalScope.webkitAudioContext;

    if (!AudioContextClass) {
      return null;
    }

    sharedAudioContext = new AudioContextClass();
    return sharedAudioContext;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to create AudioContext:', error);
    return null;
  }
};

/**
 * Acquires the one source/gain node group bound to an audio element.
 *
 * The group is cached per element: repeated calls for the same element return
 * the exact same nodes and never invoke `createMediaElementSource` a second
 * time (which browsers reject). If a cached group was previously disconnected
 * (e.g. during a config disable), the caller is responsible for reconnecting it
 * via {@link connectWebAudioNodes}.
 *
 * @param audioElement - The audio element to bind
 * @param audioContext - The shared AudioContext to create nodes with
 * @returns The cached or newly created node set, or null if creation fails
 * @internal
 */
export const acquireWebAudioNodes = (
  audioElement: HTMLAudioElement,
  audioContext: AudioContext
): WebAudioNodeSet | null => {
  const cached = elementNodeCache.get(audioElement as object);
  if (cached) {
    return cached;
  }

  const nodes = createWebAudioNodes(audioElement, audioContext);
  if (nodes) {
    elementNodeCache.set(audioElement as object, nodes);
  }
  return nodes;
};

/**
 * Ensures a node group is fully chained: source -> gain -> context destination.
 * Calling this on an already-connected group is safe (AudioNode connections to
 * the same destination are idempotent); after {@link cleanupWebAudioNodes}
 * disconnected the group, this re-establishes the chain for re-enabling Web
 * Audio.
 * @param nodes - The node set to connect
 * @param audioContext - The context whose destination is the output
 * @internal
 */
export const connectWebAudioNodes = (nodes: WebAudioNodeSet, audioContext: AudioContext): void => {
  try {
    nodes.sourceNode.connect(nodes.gainNode);
    nodes.gainNode.connect(audioContext.destination);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Error connecting Web Audio nodes:', error);
  }
};

/**
 * Creates Web Audio API nodes for an audio element
 * @param audioElement - The HTML audio element to create nodes for
 * @param audioContext - The AudioContext to use
 * @returns Web Audio API node set or null if creation fails
 * @example
 * ```typescript
 * const audio = new Audio('song.mp3');
 * const context = getAudioContext();
 * if (context) {
 *   const nodes = createWebAudioNodes(audio, context);
 *   if (nodes) {
 *     nodes.gainNode.gain.value = 0.5; // Set volume to 50%
 *   }
 * }
 * ```
 */
export const createWebAudioNodes = (
  audioElement: HTMLAudioElement,
  audioContext: AudioContext
): WebAudioNodeSet | null => {
  try {
    // Create media element source node
    const sourceNode = audioContext.createMediaElementSource(audioElement);

    // Create gain node for volume control
    const gainNode = audioContext.createGain();

    // Connect source to gain node
    sourceNode.connect(gainNode);

    // Connect gain node to destination (speakers)
    gainNode.connect(audioContext.destination);

    return {
      gainNode,
      sourceNode
    };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to create Web Audio nodes:', error);
    return null;
  }
};

/**
 * Sets volume using Web Audio API gain node
 * @param gainNode - The gain node to set volume on
 * @param volume - Volume level (0-1)
 * @param transitionDuration - Optional transition duration in milliseconds
 * @example
 * ```typescript
 * const nodes = createWebAudioNodes(audio, context);
 * if (nodes) {
 *   setWebAudioVolume(nodes.gainNode, 0.5); // Set to 50% volume
 *   setWebAudioVolume(nodes.gainNode, 0.2, 300); // Fade to 20% over 300ms
 * }
 * ```
 */
export const setWebAudioVolume = (
  gainNode: GainNode,
  volume: number,
  transitionDuration?: number
): void => {
  const clampedVolume = Math.max(0, Math.min(1, volume));
  const currentTime = gainNode.context.currentTime;

  if (transitionDuration && transitionDuration > 0) {
    // Smooth transition using Web Audio API's built-in scheduling
    gainNode.gain.cancelScheduledValues(currentTime);
    gainNode.gain.setValueAtTime(gainNode.gain.value, currentTime);
    gainNode.gain.linearRampToValueAtTime(clampedVolume, currentTime + transitionDuration / 1000);
  } else {
    // Instant change
    gainNode.gain.cancelScheduledValues(currentTime);
    gainNode.gain.value = clampedVolume;
  }
};

/**
 * Gets the current volume from a Web Audio API gain node
 * @param gainNode - The gain node to get volume from
 * @returns Current volume level (0-1)
 * @example
 * ```typescript
 * const nodes = createWebAudioNodes(audio, context);
 * if (nodes) {
 *   const volume = getWebAudioVolume(nodes.gainNode);
 *   console.log(`Current volume: ${volume * 100}%`);
 * }
 * ```
 */
export const getWebAudioVolume = (gainNode: GainNode): number => {
  return gainNode.gain.value;
};

/**
 * Resumes an AudioContext if it's in suspended state (required for autoplay policy)
 * @param audioContext - The AudioContext to resume
 * @returns Promise that resolves when context is resumed
 * @example
 * ```typescript
 * const context = getAudioContext();
 * if (context) {
 *   await resumeAudioContext(context);
 * }
 * ```
 */
export const resumeAudioContext = async (audioContext: AudioContext): Promise<void> => {
  if (audioContext.state === 'suspended') {
    try {
      await audioContext.resume();
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to resume AudioContext:', error);
      // Don't throw - handle gracefully and continue
    }
  }
};

/**
 * Cleans up Web Audio API nodes and connections
 * @param nodes - The Web Audio API node set to clean up
 * @example
 * ```typescript
 * const nodes = createWebAudioNodes(audio, context);
 * if (nodes) {
 *   // Use nodes...
 *   cleanupWebAudioNodes(nodes); // Clean up when done
 * }
 * ```
 */
export const cleanupWebAudioNodes = (nodes: WebAudioNodeSet): void => {
  try {
    // Disconnect all nodes
    nodes.sourceNode.disconnect();
    nodes.gainNode.disconnect();
  } catch (error) {
    // Ignore errors during cleanup
    // eslint-disable-next-line no-console
    console.error('Error during Web Audio cleanup:', error);
  }
};
