import { useEffect, useRef } from 'react';
import {
  cancelAnimation,
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import { mixHex } from '@/lib/color';
import { hapticLight } from '@/lib/feedback';

/** The first tap "arms" the item (tinted + one slow, subtle pulse) for this
 * long; a second tap inside the window completes it, otherwise it settles
 * back untouched. */
export const ARM_WINDOW_MS = 1000;
/** How far the armed pulse shrinks the item - barely visible on purpose. */
const ARM_PULSE_SCALE = 0.975;
/** How much of the accent color tints the armed item. */
const ARM_TINT_AMOUNT = 0.22;
const easing = Easing.inOut(Easing.quad);

interface Options {
  /** The item's background for its current status. */
  backgroundColor: string;
  /** The background it will have once toggled - faded into directly on the
   * completing tap, so the status change that follows doesn't flash back
   * through the old color. */
  toggledBackgroundColor: string;
  /** Tints the armed state. */
  accentColor: string;
  onComplete: () => void;
}

/**
 * Double-tap-to-complete for normal (check-off) tasks and sub-tasks. Returns
 * the tap handler for the whole item and the animated style (background +
 * scale) to put on its container, which must be an Animated.View and must
 * not also set its own backgroundColor.
 *
 * Color and pulse run on the UI thread, so arming never waits on a React
 * render: `base` is the status color, `armed` the tinted one, `progress`
 * blends them.
 */
export function useDoubleTapComplete({ backgroundColor, toggledBackgroundColor, accentColor, onComplete }: Options) {
  const base = useSharedValue(backgroundColor);
  const armed = useSharedValue(backgroundColor);
  const progress = useSharedValue(0);
  const scale = useSharedValue(1);
  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    base.value = backgroundColor;
  }, [backgroundColor, base]);
  useEffect(() => () => clearTimeout(armTimer.current), []);

  const animatedStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(progress.value, [0, 1], [base.value, armed.value]),
    transform: [{ scale: scale.value }],
  }));

  const settle = (duration: number) => {
    cancelAnimation(scale);
    scale.value = withTiming(1, { duration: 160, easing });
    progress.value = withTiming(0, { duration, easing });
  };

  const onPress = () => {
    if (armTimer.current) {
      // Second tap inside the window: complete (or un-complete) it.
      clearTimeout(armTimer.current);
      armTimer.current = undefined;
      base.value = toggledBackgroundColor;
      settle(220);
      hapticLight();
      onComplete();
      return;
    }
    // First tap: arm - tint it and give it one slow, subtle pulse spanning
    // the whole window.
    armed.value = mixHex(backgroundColor, accentColor, ARM_TINT_AMOUNT);
    progress.value = withTiming(1, { duration: 160, easing });
    scale.value = withSequence(
      withTiming(ARM_PULSE_SCALE, { duration: ARM_WINDOW_MS / 2, easing }),
      withTiming(1, { duration: ARM_WINDOW_MS / 2, easing })
    );
    armTimer.current = setTimeout(() => {
      armTimer.current = undefined;
      settle(260);
    }, ARM_WINDOW_MS);
  };

  return { onPress, animatedStyle };
}

/** Accessibility props for a double-tap item: screen readers already
 * activate with a double tap, so an activation completes it directly
 * instead of arming. */
export function doubleTapA11yProps(label: string, isCompleted: boolean, onComplete: () => void) {
  return {
    accessibilityRole: 'checkbox' as const,
    accessibilityLabel: label,
    accessibilityHint: isCompleted ? 'Marks it as not done' : 'Completes it',
    accessibilityState: { checked: isCompleted },
    accessibilityActions: [{ name: 'activate' as const }],
    onAccessibilityAction: () => {
      hapticLight();
      onComplete();
    },
  };
}
