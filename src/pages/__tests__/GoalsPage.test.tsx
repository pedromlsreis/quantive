import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { Goal } from '@/lib/types';

const { toast } = vi.hoisted(() => ({ toast: { info: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/contexts/PortfolioContext', () => ({ usePortfolio: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => ({ has: () => true }) }));
vi.mock('@/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ currency: { code: 'EUR', name: 'Euro', symbol: '€', locale: 'de-DE' } }),
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ numberLocale: 'en-GB' }) }));
// Only its Edit button matters here.
vi.mock('@/components/goals/GoalCard', () => ({
  GoalCard: ({ goal, onEdit }: { goal: Goal; onEdit: (g: Goal) => void }) => (
    <button type="button" onClick={() => onEdit(goal)}>{`Edit ${goal.name}`}</button>
  ),
}));

import { usePortfolio } from '@/contexts/PortfolioContext';
import GoalsPage from '../GoalsPage';

const goal: Goal = { id: 'g1', name: 'House deposit', targetAmount: 50_000, targetCurrency: 'EUR', targetDate: '2099-01-01', createdAt: '2026-01-01T00:00:00.000Z' };
const addGoal = vi.fn();
const updateGoal = vi.fn();

function openPortfolio(goals: Goal[], activePortfolioId = 'personal') {
  vi.mocked(usePortfolio).mockReturnValue({
    goals, addGoal, updateGoal, archiveGoal: vi.fn(), allSnapshots: [], activePortfolioId,
  } as unknown as ReturnType<typeof usePortfolio>);
}

function setup(goals: Goal[]) {
  openPortfolio(goals);
  return render(<GoalsPage />);
}

function fillNewGoal() {
  fireEvent.click(screen.getByRole('button', { name: 'Add your first goal' }));
  fireEvent.change(screen.getByLabelText('Goal name'), { target: { value: 'House deposit' } });
  fireEvent.change(screen.getByLabelText('Target amount'), { target: { value: '50000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add goal' }));
}

beforeEach(() => { vi.clearAllMocks(); });

describe('Goals page', () => {
  it('closes the form once a new goal is kept', () => {
    addGoal.mockReturnValue(goal);
    setup([]);
    fillNewGoal();
    expect(addGoal).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Value: protects=a goal the portfolio refused (still loading, failed to load, read-only) stays typed in the open form;
  // fails_when=the page closes the form whatever addGoal or updateGoal answers, so the typed goal is gone;
  // why_new=GoalsPage.allPortfolios covers the view without a form; seam=none; no_claim=when the context refuses (PortfolioContext mocked; component only)
  it('keeps the form open with what was typed when a new goal is refused', () => {
    addGoal.mockReturnValue(null);
    setup([]);
    fillNewGoal();
    expect(screen.getByLabelText('Goal name')).toHaveValue('House deposit');
    expect(screen.getByLabelText('Target amount')).toHaveValue('50000');
    expect(screen.getByRole('alert')).toHaveTextContent(/wasn't saved/);
  });

  it('keeps the form open when a change to a goal is refused', () => {
    updateGoal.mockReturnValue(false);
    setup([goal]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit House deposit' }));
    fireEvent.change(screen.getByLabelText('Goal name'), { target: { value: 'Flat deposit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(updateGoal).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('Goal name')).toHaveValue('Flat deposit');
    expect(screen.getByRole('alert')).toHaveTextContent(/wasn't saved/);
  });

  // Value: protects=a goal typed for one portfolio is never saved into another that opens under the form;
  // fails_when=the form stays open across the change and saves into whichever portfolio is open then;
  // why_new=the tests above stay in one portfolio; seam=none; no_claim=what opens another portfolio (PortfolioContext mocked; component only)
  it('closes the form and says so when another portfolio opens', () => {
    const { rerender } = setup([]);
    fireEvent.click(screen.getByRole('button', { name: 'Add your first goal' }));
    fireEvent.change(screen.getByLabelText('Goal name'), { target: { value: 'House deposit' } });
    openPortfolio([], 'p1');
    rerender(<GoalsPage />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(addGoal).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The goal form closed.*nothing was saved/i));
  });

  // Value: protects=a goal's amount isn't multiplied by a thousand when something else about it is edited;
  // fails_when=the form shows three decimals after a point, which reads back as a thousands group;
  // why_new=the tests above use a whole amount; seam=none; no_claim=none
  it('keeps an amount with three decimals when only the name changes', () => {
    updateGoal.mockReturnValue(true);
    setup([{ ...goal, targetAmount: 1234.567 }]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit House deposit' }));
    fireEvent.change(screen.getByLabelText('Goal name'), { target: { value: 'Flat deposit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(updateGoal.mock.calls[0][1].targetAmount).toBeCloseTo(1234.57, 2);
  });
});
