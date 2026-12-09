import { useEffect, useRef, useState } from "react";
import { Camera, FileText, RefreshCw } from "lucide-react";
import ConfirmModal from "./ConfirmModal";
import { createExpense, deleteExpense, fetchExpenseCategories, fetchExpenseReceipt, replaceExpenseReceipt, updateExpense } from "../lib/api";
import { currency } from "../lib/currency";
import { prepareReceipt } from "../lib/receiptImage";
import type { Expense, ExpenseCategory } from "../types";

type Props = {
  /** The expense to edit; none to record a new one. */
  expense?: Expense;
  onClose: () => void;
  /** After a save: the saved expense. After a delete: null. */
  onSaved: (expense: Expense | null) => void;
};

type Step = "form" | "confirmSave" | "confirmDelete";

/** A picked receipt: what's uploaded, and a preview of it. */
type PickedReceipt = { blob: Blob; previewUrl: string; isPdf: boolean };

/**
 * Record an expense — amount, type, and a photo of the receipt as proof — or
 * edit / delete one. Saving and deleting change Zoho, so each goes through a
 * confirmation that says exactly what will happen, with the "load then
 * shoot" button (a quick double-tap is never enough).
 */
export default function ExpenseModal({ expense, onClose, onSaved }: Props) {
  const isEdit = !!expense;
  const [amount, setAmount] = useState(expense ? String(expense.amount) : "");
  const [accountId, setAccountId] = useState(expense?.account_id ?? "");
  const [description, setDescription] = useState(expense?.description ?? "");
  const [receipt, setReceipt] = useState<PickedReceipt | null>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [categories, setCategories] = useState<ExpenseCategory[] | null>(null);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("form");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // The receipt already on Zoho, shown when editing.
  const [savedReceipt, setSavedReceipt] = useState<{ url: string; isPdf: boolean } | null>(null);
  const [savedReceiptError, setSavedReceiptError] = useState<string | null>(null);

  function loadCategories(force = false) {
    setCategoriesError(null);
    fetchExpenseCategories({ force })
      .then(setCategories)
      .catch((err: Error) => setCategoriesError(err.message));
  }
  useEffect(() => {
    fetchExpenseCategories()
      .then(setCategories)
      .catch((err: Error) => setCategoriesError(err.message));
  }, []);

  useEffect(() => {
    if (!expense?.has_receipt) return;
    let url = "";
    let cancelled = false;
    fetchExpenseReceipt(expense.expense_id)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSavedReceipt({ url, isPdf: blob.type.includes("pdf") });
      })
      .catch((err: Error) => !cancelled && setSavedReceiptError(err.message));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [expense]);

  useEffect(() => () => {
    if (receipt) URL.revokeObjectURL(receipt.previewUrl);
  }, [receipt]);

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setIsPreparing(true);
    setError(null);
    try {
      const blob = await prepareReceipt(file);
      setReceipt({ blob, previewUrl: URL.createObjectURL(blob), isPdf: blob.type.includes("pdf") });
    } finally {
      setIsPreparing(false);
    }
  }

  const parsedAmount = Math.round(Number(amount) * 100) / 100;
  const category = categories?.find((c) => c.account_id === accountId);
  const categoryName = category?.account_name ?? expense?.account_name ?? "";
  const trimmedDescription = description.trim();

  const changes: string[] = [];
  if (expense) {
    if (parsedAmount !== expense.amount) changes.push(`amount ${currency(expense.amount)} → ${currency(parsedAmount)}`);
    if (accountId !== expense.account_id) changes.push(`type ${expense.account_name || "—"} → ${categoryName}`);
    if (trimmedDescription !== expense.description) changes.push("the note");
    if (receipt) changes.push("the receipt photo (the old one is replaced)");
  }

  function handleContinue() {
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) return setError("Enter an amount more than 0");
    if (!accountId) return setError("Choose the expense type");
    if (!isEdit && !receipt) return setError("Add a photo of the receipt");
    if (isEdit && changes.length === 0) return setError("Nothing has changed");
    setError(null);
    setStep("confirmSave");
  }

  async function save() {
    setIsSaving(true);
    setError(null);
    try {
      const input = { amount: parsedAmount, account_id: accountId, description: trimmedDescription };
      if (!expense) {
        onSaved(await createExpense(input, receipt!.blob));
        return;
      }
      const detailsChanged = parsedAmount !== expense.amount || accountId !== expense.account_id || trimmedDescription !== expense.description;
      let saved = detailsChanged ? await updateExpense(expense.expense_id, input) : expense;
      if (receipt) {
        await replaceExpenseReceipt(expense.expense_id, receipt.blob);
        saved = { ...saved, has_receipt: true };
      }
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the expense");
      setIsSaving(false);
    }
  }

  async function remove() {
    if (!expense) return;
    setIsSaving(true);
    setError(null);
    try {
      await deleteExpense(expense.expense_id);
      onSaved(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't delete the expense");
      setIsSaving(false);
    }
  }

  if (step === "confirmSave") {
    const message = expense
      ? `Change the ${currency(expense.amount)} ${expense.account_name} expense of ${expense.date} in Zoho: ${changes.join("; ")}. You can edit it again later.`
      : `Record an expense of ${currency(parsedAmount)} for ${categoryName}${trimmedDescription ? ` (${trimmedDescription})` : ""} in Zoho, dated today, with the receipt photo. You can edit or delete it later.`;
    return (
      <ConfirmModal
        title={expense ? "Save Changes?" : "Record Expense?"}
        message={message}
        confirmLabel={isSaving ? "Saving..." : expense ? "Save changes" : "Record expense"}
        requireDoubleTap
        armedLabel="Tap again to save"
        error={error}
        isConfirming={isSaving}
        onConfirm={save}
        onCancel={() => (isSaving ? undefined : setStep("form"))}
      />
    );
  }

  if (step === "confirmDelete" && expense) {
    return (
      <ConfirmModal
        title="Delete Expense?"
        message={`Delete the ${currency(expense.amount)} ${expense.account_name} expense of ${expense.date}${expense.has_receipt ? " and its receipt" : ""} from Zoho. This can't be undone.`}
        confirmLabel={isSaving ? "Deleting..." : "Delete expense"}
        requireDoubleTap
        armedLabel="Tap again to delete"
        error={error}
        isConfirming={isSaving}
        onConfirm={remove}
        onCancel={() => (isSaving ? undefined : setStep("form"))}
      />
    );
  }

  const shownReceipt = receipt ? { url: receipt.previewUrl, isPdf: receipt.isPdf } : savedReceipt;

  return (
    <div className="modal-overlay">
      <div className="modal-overlay__backdrop" onClick={onClose} />
      <div className="modal expense-modal">
        <div className="modal__title">{isEdit ? "Edit Expense" : "New Expense"}</div>
        {expense && <div className="invoice-details__summary-row">{expense.date}</div>}

        <div className="field" style={{ marginTop: 12 }}>
          <label className="field-label" htmlFor="expense-amount">
            Amount spent
          </label>
          <input
            id="expense-amount"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            className="input expense-modal__amount"
            placeholder="0.00"
            value={amount}
            autoFocus={!isEdit}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>

        <div className="field">
          <span className="field-label">Type</span>
          {categories === null && !categoriesError && <div className="field-hint">Loading types...</div>}
          {categoriesError && (
            <div className="form-error">
              {categoriesError}{" "}
              <button type="button" className="link-btn" onClick={() => loadCategories(true)}>
                Try again
              </button>
            </div>
          )}
          {categories && categories.length === 0 && (
            <div className="field-hint">No expense types found in Zoho. Add one there (Expenses → categories), then reload.</div>
          )}
          {categories && categories.length > 0 && (
            <div className="expense-modal__types">
              {categories.map((c) => (
                <button
                  key={c.account_id}
                  type="button"
                  className={`wa-chip${c.account_id === accountId ? " wa-chip--active" : ""}`}
                  aria-pressed={c.account_id === accountId}
                  onClick={() => setAccountId(c.account_id)}
                >
                  {c.account_name}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="field">
          <span className="field-label">Receipt</span>
          <input
            ref={fileInput}
            type="file"
            accept="image/*,application/pdf"
            hidden
            onChange={(e) => {
              void handleFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {shownReceipt ? (
            <div className="expense-modal__receipt">
              {shownReceipt.isPdf ? (
                <a href={shownReceipt.url} target="_blank" rel="noreferrer" className="expense-modal__pdf">
                  <FileText size={18} /> Receipt (PDF)
                </a>
              ) : (
                <a href={shownReceipt.url} target="_blank" rel="noreferrer">
                  <img src={shownReceipt.url} alt="Receipt" />
                </a>
              )}
              <button type="button" className="btn btn--secondary" disabled={isPreparing} onClick={() => fileInput.current?.click()}>
                <RefreshCw size={14} /> {isPreparing ? "Preparing..." : "Change photo"}
              </button>
            </div>
          ) : (
            <>
              {expense?.has_receipt && !savedReceiptError && <div className="field-hint">Loading receipt...</div>}
              {savedReceiptError && <div className="field-hint">{savedReceiptError}</div>}
              <button
                type="button"
                className="btn btn--dashed btn--full expense-modal__add-receipt"
                disabled={isPreparing}
                onClick={() => fileInput.current?.click()}
              >
                <Camera size={18} /> {isPreparing ? "Preparing..." : "Take or choose a photo"}
              </button>
            </>
          )}
        </div>

        <div className="field">
          <label className="field-label" htmlFor="expense-note">
            Note (optional)
          </label>
          <input
            id="expense-note"
            className="input"
            maxLength={500}
            placeholder="What was it for?"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        {error && <div className="form-error">{error}</div>}
        <div className="invoice-details__actions" style={{ marginTop: 14 }}>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={isPreparing} onClick={handleContinue}>
            {isEdit ? "Save" : "Save expense"}
          </button>
        </div>
        {isEdit && (
          <div style={{ marginTop: 12, textAlign: "center" }}>
            <button
              type="button"
              className="link-btn btn--danger-text"
              onClick={() => {
                setError(null);
                setStep("confirmDelete");
              }}
            >
              Delete expense
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
