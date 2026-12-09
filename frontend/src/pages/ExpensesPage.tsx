import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Paperclip, Plus } from "lucide-react";
import ExpenseModal from "../components/ExpenseModal";
import RefreshButton from "../components/RefreshButton";
import { fetchExpenses } from "../lib/api";
import { currency } from "../lib/currency";
import type { Expense } from "../types";

type Props = {
  onBack: () => void;
};

const DAYS_SHOWN = 30;

/**
 * Expenses, opened from the receipt button in the header (always one tap
 * away, without a tab of its own): a big "Add expense" button, then the last
 * 30 days' expenses, newest first. Tapping one opens it to edit or delete.
 */
export default function ExpensesPage({ onBack }: Props) {
  const [expenses, setExpenses] = useState<Expense[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // undefined: closed; null: a new expense; an expense: editing it.
  const [editing, setEditing] = useState<Expense | null | undefined>(undefined);

  const load = useCallback(() => {
    setError(null);
    return fetchExpenses(DAYS_SHOWN)
      .then(setExpenses)
      .catch((err: Error) => setError(err.message));
  }, []);
  useEffect(() => {
    fetchExpenses(DAYS_SHOWN)
      .then(setExpenses)
      .catch((err: Error) => setError(err.message));
  }, []);

  function handleSaved(saved: Expense | null) {
    const previous = editing;
    setEditing(undefined);
    setExpenses((list) => {
      const rest = (list ?? []).filter((e) => e.expense_id !== (saved?.expense_id ?? previous?.expense_id));
      return saved ? [saved, ...rest].sort((a, b) => b.date.localeCompare(a.date)) : rest;
    });
  }

  const total = (expenses ?? []).reduce((sum, e) => sum + e.amount, 0);

  return (
    <div>
      <div className="page-header">
        <button type="button" className="icon-btn" onClick={onBack} aria-label="Back">
          <ArrowLeft size={18} />
        </button>
        <RefreshButton onRefresh={load} />
      </div>

      <h1 className="page-title" style={{ marginTop: 12 }}>
        Expenses
      </h1>

      <button type="button" className="btn btn--primary btn--full expenses-page__add" onClick={() => setEditing(null)}>
        <Plus size={18} /> Add expense
      </button>

      {error && <div className="form-error">{error}</div>}

      <div className="expenses-page__summary">
        <span>Last {DAYS_SHOWN} days</span>
        {expenses && <span className="expenses-page__total">{currency(total)}</span>}
      </div>

      {expenses === null && !error && <div className="field-hint">Loading expenses...</div>}
      {expenses && expenses.length === 0 && <div className="field-hint">No expenses in the last {DAYS_SHOWN} days.</div>}

      <div className="expenses-page__list">
        {expenses?.map((expense) => (
          <button key={expense.expense_id} type="button" className="expense-row" onClick={() => setEditing(expense)}>
            <span className="expense-row__main">
              <span className="expense-row__type">{expense.account_name || "Expense"}</span>
              <span className="expense-row__meta">
                {expense.date}
                {expense.description ? ` · ${expense.description}` : ""}
              </span>
            </span>
            <span className="expense-row__side">
              {expense.has_receipt && <Paperclip size={14} aria-label="Has receipt" className="expense-row__clip" />}
              <span className="expense-row__amount">{currency(expense.amount)}</span>
            </span>
          </button>
        ))}
      </div>

      {editing !== undefined && (
        <ExpenseModal expense={editing ?? undefined} onClose={() => setEditing(undefined)} onSaved={handleSaved} />
      )}
    </div>
  );
}
