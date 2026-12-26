// @vitest-environment happy-dom

/**
 * Unit tests for PipelineConfigEditor component.
 *
 * Tests the config editor lifecycle: initial render with prop values, input
 * interactions (number + checkbox), save flow (success + Saved! timer +
 * error handling), and button states (Save / Saving… / Saved! / disabled).
 *
 * React's useTransition is mocked (isPending=false, synchronous callback) to
 * isolate the component's own state logic and to avoid happy-dom's limitation
 * where disabled buttons don't fire onClick.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { PipelineConfig } from '@/app/actions/pipeline';

// ── Hoisted mocks ───────────────────────────────────────────────────────────

const mockSavePipelineConfig = vi.hoisted(() => vi.fn());

vi.mock('@/app/actions/pipeline', () => ({
  savePipelineConfig: ((config: PipelineConfig) =>
    mockSavePipelineConfig(config)) as typeof import('@/app/actions/pipeline').savePipelineConfig,
}));

const mockStartTransition = vi.hoisted(() =>
  vi.fn((cb: () => void) => {
    // Call the callback synchronously (matching the real startTransition
    // behaviour in non-concurrent mode) and suppress any unhandled promise
    // rejections from async callbacks — the real startTransition handles
    // these internally.
    try {
      const result = cb() as unknown;
      if (result instanceof Promise) result.catch(() => { /* best-effort */ });
    } catch {
      /* suppress sync errors too */
    }
  })
);

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useTransition: () => [false, mockStartTransition],
  };
});

// ── Imports (after mocks) ───────────────────────────────────────────────────

import { PipelineConfigEditor } from '@/components/pipeline-config';

// ── Helpers ─────────────────────────────────────────────────────────────────

const defaultConfig: PipelineConfig = {
  maxQaAttempts: 3,
  maxQaRounds: 9,
  maxScopeStall: 2,
  maxScopeReplans: 6,
  parallelSubtasks: true,
  autoModeMaxParallel: 1,
  idleStallMinutes: 15,
  toolStallMinutes: 30,
  maxImplementRetries: 3,
  recordHistoryInGit: true,
  includePhasesTrailer: true,
};

function renderComponent(config: PipelineConfig = defaultConfig) {
  render(<PipelineConfigEditor config={config} />);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('PipelineConfigEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSavePipelineConfig.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Initial render ───────────────────────────────────────────────────

  describe('initial render', () => {
    it('renders the Max QA attempts label and input', () => {
      renderComponent();
      expect(screen.getByText('Max QA attempts')).toBeInTheDocument();
      const input = screen.getAllByRole('spinbutton')[0];
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue(3);
    });

    it('renders the Max implement retries label and input', () => {
      renderComponent();
      expect(screen.getByText('Max implement retries')).toBeInTheDocument();
      const input = screen.getAllByRole('spinbutton')[4];
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue(3);
    });

    it('renders the Parallel subtasks label and checkbox', () => {
      renderComponent();
      expect(screen.getByText('Parallel subtasks')).toBeInTheDocument();
      const checkbox = screen.getAllByRole('checkbox')[0];
      expect(checkbox).toBeInTheDocument();
      expect(checkbox).toBeChecked();
    });

    it('renders the Save Pipeline Config button', () => {
      renderComponent();
      expect(
        screen.getByRole('button', { name: 'Save Pipeline Config' })
      ).toBeInTheDocument();
    });

    it('renders with custom config values from props', () => {
      renderComponent({ maxQaAttempts: 5, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: false, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });
      expect(screen.getAllByRole('spinbutton')[0]).toHaveValue(5);
      expect(screen.getAllByRole('checkbox')[0]).not.toBeChecked();
    });

    it('does not show Saved! or Saving… initially', () => {
      renderComponent();
      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      expect(screen.queryByText('Saving…')).not.toBeInTheDocument();
    });
  });

  // ── Input interactions ───────────────────────────────────────────────

  describe('input interactions', () => {
    it('updates maxQaAttempts when the number input changes', () => {
      renderComponent();
      const input = screen.getAllByRole('spinbutton')[0];
      fireEvent.change(input, { target: { value: '7' } });
      expect(input).toHaveValue(7);
    });

    it('updates maxImplementRetries when the number input changes', () => {
      renderComponent();
      const input = screen.getAllByRole('spinbutton')[4];
      fireEvent.change(input, { target: { value: '5' } });
      expect(input).toHaveValue(5);
    });

    it('toggles parallelSubtasks when the checkbox is clicked', () => {
      renderComponent({ maxQaAttempts: 3, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: true, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });
      const checkbox = screen.getAllByRole('checkbox')[0];
      fireEvent.click(checkbox);
      expect(checkbox).not.toBeChecked();
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
    });

    it('defaults parallelSubtasks to unchecked when config says false', () => {
      renderComponent({ maxQaAttempts: 3, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: false, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });
      expect(screen.getAllByRole('checkbox')[0]).not.toBeChecked();
    });
  });

  // ── Save flow ────────────────────────────────────────────────────────

  describe('save flow', () => {
    it('includes a changed maxImplementRetries in the saved config', async () => {
      renderComponent();

      fireEvent.change(screen.getAllByRole('spinbutton')[4], { target: { value: '5' } });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledWith(
        expect.objectContaining({ maxImplementRetries: 5 }),
      );
    });

    it('calls savePipelineConfig with current values on save click', async () => {
      renderComponent();

      // Change values to non-defaults
      fireEvent.change(screen.getAllByRole('spinbutton')[0], { target: { value: '4' } });
      fireEvent.click(screen.getAllByRole('checkbox')[0]);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledWith({
        maxQaAttempts: 4,
        maxQaRounds: 9,
        maxScopeStall: 2,
        maxScopeReplans: 6,
        parallelSubtasks: false,
        autoModeMaxParallel: 1,
        idleStallMinutes: 15,
        toolStallMinutes: 30,
        maxImplementRetries: 3,
        recordHistoryInGit: true,
        includePhasesTrailer: true,
      });
    });

    it('shows Saved! after successful save', async () => {
      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(screen.getByText('Saved!')).toBeInTheDocument();
    });

    it('does not show Saved! when the transition callback is not invoked', () => {
      // When startTransition never calls the callback, savePipelineConfig is
      // never reached, so setSaved(true) never runs.
      mockStartTransition.mockImplementationOnce(() => {
        // Don't call the callback — simulates a pending transition.
      });

      renderComponent();

      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      // Button stays at "Save Pipeline Config" — Saved! never appears.
      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Save Pipeline Config' })
      ).toBeInTheDocument();
    });

    it('reverts Saved! back to Save Pipeline Config after 2 seconds', async () => {
      vi.useFakeTimers();
      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(screen.getByText('Saved!')).toBeInTheDocument();

      // Advance past 2 seconds
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });

      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Save Pipeline Config' })
      ).toBeInTheDocument();
    });

    it('does not revert Saved! before 2 seconds', async () => {
      vi.useFakeTimers();
      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(screen.getByText('Saved!')).toBeInTheDocument();

      // Advance only 1 second — Saved! should still be showing
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });

      expect(screen.getByText('Saved!')).toBeInTheDocument();
    });

    it('clears the Saved! revert timer on unmount and does not fire afterwards', async () => {
      vi.useFakeTimers();
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { /* observed below */ });
      try {
        const { unmount } = render(<PipelineConfigEditor config={defaultConfig} />);

        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
        });
        expect(screen.getByText('Saved!')).toBeInTheDocument();

        // React/scheduler may call setTimeout too: pick the component's timer by its 2000 ms delay.
        const idx = setTimeoutSpy.mock.calls.findIndex((c) => c[1] === 2000);
        expect(idx).toBeGreaterThanOrEqual(0);
        const timerId = setTimeoutSpy.mock.results[idx].value;

        unmount();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timerId);

        expect(() => vi.advanceTimersByTime(2100)).not.toThrow();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('keeps at most one 2000 ms timer pending across repeated saves and reverts 2100 ms after the first', async () => {
      vi.useFakeTimers();
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      try {
        render(<PipelineConfigEditor config={defaultConfig} />);
        let now = 0;

        // pending = 2000 ms timers created − cleared − fired (fired = created ≥ 2000 ms ago)
        const pending = () => {
          const created: { id: unknown; at: number }[] = [];
          setTimeoutSpy.mock.calls.forEach((c, i) => {
            if (c[1] === 2000) created.push({ id: setTimeoutSpy.mock.results[i].value, at: createdAt[i] ?? 0 });
          });
          const cleared: unknown[] = clearTimeoutSpy.mock.calls.map((c) => c[0]);
          return created.filter((t) => !cleared.includes(t.id) && now - t.at < 2000).length;
        };
        const createdAt: Record<number, number> = {};
        const stamp = () => {
          setTimeoutSpy.mock.calls.forEach((_, i) => {
            if (!(i in createdAt)) createdAt[i] = now;
          });
        };
        const advance = async (ms: number) => {
          await act(async () => {
            vi.advanceTimersByTime(ms);
          });
          now += ms;
          stamp();
          expect(pending()).toBeLessThanOrEqual(1);
        };
        const save = async () => {
          await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /^(Save Pipeline Config|Saved!)$/ }));
          });
          stamp();
          expect(pending()).toBeLessThanOrEqual(1);
        };

        await save();
        expect(screen.getByText('Saved!')).toBeInTheDocument();
        await advance(500);
        await save();
        await advance(500); // t = 1000 ms
        expect(screen.getByText('Saved!')).toBeInTheDocument();
        await advance(1100); // t = 2100 ms
        expect(screen.getByRole('button', { name: 'Save Pipeline Config' })).toBeInTheDocument();
        expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('uses savePipelineConfig with default config values when unchanged', async () => {
      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledWith(defaultConfig);
    });
  });

  // ── Error handling ───────────────────────────────────────────────────

  describe('error handling', () => {
    it('does not show Saved! when save fails', async () => {
      mockSavePipelineConfig.mockRejectedValue(new Error('Save failed'));

      renderComponent();

      // The component catches errors in startTransition — we need to see
      // if the error is swallowed or surfaced.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      // The component's catch block is empty (no error state), so Saved!
      // should NOT appear since setSaved(true) is not reached on rejection.
      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      // Button should return to its idle label since the catch ran and
      // the transition finished.
      expect(
        screen.getByRole('button', { name: 'Save Pipeline Config' })
      ).toBeInTheDocument();
    });

    it('allows retrying save after a failure', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce(new Error('First fail'));
      mockSavePipelineConfig.mockResolvedValueOnce(undefined);

      renderComponent();

      // First save — fails
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();

      // Second save — succeeds
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        expect(screen.getByText('Saved!')).toBeInTheDocument();
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledTimes(2);
    });
  });

  // ── Prop changes ─────────────────────────────────────────────────────

  describe('prop initialization', () => {
    it('initializes state from props on first render', () => {
      // Render with non-default values
      const { rerender } = render(
        <PipelineConfigEditor config={{ maxQaAttempts: 1, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: false, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true }} />
      );

      expect(screen.getAllByRole('spinbutton')[0]).toHaveValue(1);
      expect(screen.getAllByRole('checkbox')[0]).not.toBeChecked();

      // NOTE: The component uses useState(config.maxQaAttempts) without
      // a useEffect to re-sync, so prop changes after initial render don't
      // update the input values — this is the expected behaviour.
      rerender(
        <PipelineConfigEditor config={{ maxQaAttempts: 8, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: true, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true }} />
      );

      // Values remain at the initial render values, not the new props.
      expect(screen.getAllByRole('spinbutton')[0]).toHaveValue(1);
      expect(screen.getAllByRole('checkbox')[0]).not.toBeChecked();
    });
  });

  // ── Edge cases ───────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('handles maxQaAttempts at the minimum boundary (1)', () => {
      renderComponent({ maxQaAttempts: 1, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: true, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });
      expect(screen.getAllByRole('spinbutton')[0]).toHaveValue(1);
    });

    it('handles maxQaAttempts at the maximum boundary (10)', () => {
      renderComponent({ maxQaAttempts: 10, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: true, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });
      expect(screen.getAllByRole('spinbutton')[0]).toHaveValue(10);
    });

    it('saves immediately after toggling parallelSubtasks', async () => {
      renderComponent({ maxQaAttempts: 2, maxQaRounds: 30, maxScopeStall: 2, maxScopeReplans: 6, parallelSubtasks: true, autoModeMaxParallel: 1, idleStallMinutes: 15, toolStallMinutes: 30, maxImplementRetries: 3, recordHistoryInGit: true, includePhasesTrailer: true });

      fireEvent.click(screen.getAllByRole('checkbox')[0]);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledWith({
        maxQaAttempts: 2,
        maxQaRounds: 30,
        maxScopeStall: 2,
        maxScopeReplans: 6,
        parallelSubtasks: false,
        autoModeMaxParallel: 1,
        idleStallMinutes: 15,
        toolStallMinutes: 30,
        maxImplementRetries: 3,
        recordHistoryInGit: true,
        includePhasesTrailer: true,
      });
    });

    it('multiple rapid saves all call savePipelineConfig', async () => {
      vi.useFakeTimers();
      renderComponent();

      // First save
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(screen.getByText('Saved!')).toBeInTheDocument();

      // Advance past the 2s "Saved!" timeout so the button reverts
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });

      // Second save
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      // Advance again
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });

      // Third save
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      expect(mockSavePipelineConfig).toHaveBeenCalledTimes(3);
    });
  });

  // ── AC19: Max QA rounds ──────────────────────────────────────────────

  describe('AC19 Max QA rounds', () => {
    it('renders Max QA rounds immediately after Max QA attempts with config value, min 1, max 30', () => {
      renderComponent();
      const inputs = screen.getAllByRole('spinbutton');
      expect(inputs[0]).toHaveAttribute('max', '10');
      expect(inputs[1]).toHaveValue(9);
      expect(inputs[1]).toHaveAttribute('min', '1');
      expect(inputs[1]).toHaveAttribute('max', '30');
      const labels = screen.getAllByText(/^Max QA /).map(l => l.textContent);
      expect(labels).toEqual(['Max QA attempts', 'Max QA rounds']);
    });

    it('describes both budgets in wrapper tooltips', () => {
      renderComponent();
      expect(screen.getByText('Max QA attempts').parentElement).toHaveAttribute(
        'title',
        expect.stringContaining('Consecutive QA rounds without progress'),
      );
      expect(screen.getByText('Max QA rounds').parentElement).toHaveAttribute(
        'title',
        expect.stringContaining('Hard cap on the total number of QA rounds'),
      );
    });

    it('includes maxQaRounds in the saved config', async () => {
      renderComponent();
      fireEvent.change(screen.getAllByRole('spinbutton')[1], { target: { value: '12' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(mockSavePipelineConfig).toHaveBeenCalledWith(expect.objectContaining({ maxQaRounds: 12 }));
    });

    it('rejects maxQaRounds < maxQaAttempts client-side without calling savePipelineConfig', async () => {
      renderComponent();
      fireEvent.change(screen.getAllByRole('spinbutton')[1], { target: { value: '2' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(mockSavePipelineConfig).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Failed to save pipeline config: Max QA rounds (2) must be at least Max QA attempts (3)',
      );
      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
    });

    it('renders the scope budget inputs and saves them', async () => {
      renderComponent();
      expect(screen.getByText('Max scope stall')).toBeInTheDocument();
      expect(screen.getByText('Max scope replans')).toBeInTheDocument();
      fireEvent.change(screen.getAllByRole('spinbutton')[3], { target: { value: '8' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(mockSavePipelineConfig).toHaveBeenCalledWith(expect.objectContaining({ maxScopeStall: 2, maxScopeReplans: 8 }));
    });

    it('rejects maxScopeReplans < maxScopeStall client-side without calling savePipelineConfig', async () => {
      renderComponent();
      fireEvent.change(screen.getAllByRole('spinbutton')[3], { target: { value: '1' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(mockSavePipelineConfig).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Failed to save pipeline config: Max scope replans (1) must be at least Max scope stall (2)',
      );
    });

    it('allows maxQaRounds equal to maxQaAttempts', async () => {
      renderComponent();
      fireEvent.change(screen.getAllByRole('spinbutton')[1], { target: { value: '3' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      expect(mockSavePipelineConfig).toHaveBeenCalledWith(expect.objectContaining({ maxQaAttempts: 3, maxQaRounds: 3 }));
    });
  });

  // ── Raw-throw path (regression) ───────────────────────────────────

  describe('raw-throw path (regression)', () => {
    it('surfaces role="alert" banner when savePipelineConfig rejects', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce(new Error('validation rejected: invalid cron'));

      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        const banner = screen.getByRole('alert');
        expect(banner).toHaveTextContent('Failed to save pipeline config: validation rejected: invalid cron');
      });
    });

    it('does not show "Saved!" when savePipelineConfig throws', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce(new Error('disk full'));

      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        expect(screen.getByRole('alert')).toBeInTheDocument();
      });
      expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
      // Button reverts to the idle label since setSaved(true) was never reached.
      expect(screen.getByRole('button', { name: 'Save Pipeline Config' })).toBeInTheDocument();
    });

    it('uses "Unknown error" fallback for non-Error rejects', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce('plain string reason' as unknown as Error);

      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('Failed to save pipeline config: Unknown error');
      });
    });

    it('dismisses the role="alert" banner when the ✕ button is clicked', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce(new Error('temporary'));

      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        expect(screen.getByRole('alert')).toBeInTheDocument();
      });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
      });

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('a subsequent successful save clears a prior error banner', async () => {
      mockSavePipelineConfig.mockRejectedValueOnce(new Error('first attempt fails'));
      mockSavePipelineConfig.mockResolvedValueOnce(undefined);

      renderComponent();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });
      await waitFor(() => {
        expect(screen.getByRole('alert')).toBeInTheDocument();
      });

      // Click save again — handleSave calls setError(null) before re-running.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save Pipeline Config' }));
      });

      await waitFor(() => {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('Saved!')).toBeInTheDocument();
      });
    });
  });
});
