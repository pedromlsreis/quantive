import { it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { leaveDemo } = vi.hoisted(() => ({ leaveDemo: vi.fn() }));
vi.mock('@/contexts/PortfolioContext', () => ({ usePortfolio: () => ({ leaveDemo }) }));

import { ADD_MEASUREMENT_EVENT } from '@/lib/appEvents';
import { DemoBanner } from '../DemoBanner';

// Value: protects="Use my own numbers" puts the user's own portfolio back before the entry form opens on it;
// fails_when=the button opens the form over the demo, or leaves the demo and opens nothing;
// why_new=PortfolioContext.demo.test.tsx covers leaving the demo, not this button; seam=none; no_claim=what the form then shows (AppShell listens; component only)
it('leaves the demo, then opens the entry form', () => {
  const opened = vi.fn();
  window.addEventListener(ADD_MEASUREMENT_EVENT, opened);
  render(<DemoBanner />);
  fireEvent.click(screen.getByRole('button', { name: 'Use my own numbers' }));
  window.removeEventListener(ADD_MEASUREMENT_EVENT, opened);
  expect(leaveDemo).toHaveBeenCalledOnce();
  expect(opened).toHaveBeenCalledOnce();
  expect(leaveDemo.mock.invocationCallOrder[0]).toBeLessThan(opened.mock.invocationCallOrder[0]);
});
