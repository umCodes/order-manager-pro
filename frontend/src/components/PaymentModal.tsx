import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { currency } from "../lib/currency";
import { useConfirmArmedAction } from "../hooks/useConfirmArmedAction";
import { getContactList, getPrimaryContact } from "../lib/contacts";
import NotifyContactModal from "./NotifyContactModal";
import type { Contact } from "../types";

type NotifyStep = "amount" | "confirmNotify" | "pickContact";

type Props = {
  /** Heading/subject shown above the balance, e.g. customer or invoice name. */
  title: string;
  outstandingBalance: number;
  /**
   * Whether the amount field starts pre-filled with the outstanding balance.
   * Defaults to true (invoice/draft payments). Customer-level payments pass
   * false so the field starts blank, since the customer's total balance
   * isn't necessarily what's being paid right now and pre-filling it risks
   * the full amount being recorded by mistake.
   */
  prefillAmount?: boolean;
  isSaving: boolean;
  /** Error from the last submit attempt (e.g. API failure), shown below the input. */
  submitError?: string | null;
  /** Whether to show the collapsible discount field. */
  allowDiscount?: boolean;
  /**
   * Whether a discount can be saved with an amount of 0 — recording just the
   * discount. The WhatsApp step is skipped then, as there's no payment to confirm.
   */
  allowDiscountOnly?: boolean;
  /**
   * Number of items that would be split into a new draft if the user opts
   * in, when only some of the invoice's items are selected. Omit/0 to hide
   * the split checkbox entirely (no selection, or the whole invoice).
   */
  itemsToSplitCount?: number;
  /**
   * The customer being notified. When they have more than one contact, a
   * picker step follows the "notify?" confirmation so the user chooses
   * which one receives the message; with a single contact that step is
   * skipped and it's used automatically.
   */
  customer: Contact;
  onCancel: () => void;
  onSubmit: (
    amount: number,
    discount?: number,
    createNewDraft?: boolean,
    notify?: boolean,
    notifyContactIds?: string[],
  ) => void;
};

/**
 * Shared "record a payment" modal used on both the invoice and customer
 * detail pages. Pre-fills the full outstanding balance and requires the
 * save button to be clicked twice (see useConfirmArmedAction) before
 * submitting. When allowDiscount is set, a collapsible discount field lets
 * the invoice's total be reduced (via an entity-level Zoho discount) before
 * the payment is applied. When itemsToSplitCount is set, a checkbox lets the
 * user opt into splitting the unselected items into a new draft first. Once
 * the amount step is confirmed, a second step asks whether to notify the
 * customer on WhatsApp; if they have multiple contacts, a third step lets
 * the user pick which one before the payment is actually submitted.
 */
export default function PaymentModal({
  title,
  outstandingBalance,
  prefillAmount = true,
  isSaving,
  submitError,
  allowDiscount,
  allowDiscountOnly,
  itemsToSplitCount,
  customer,
  onCancel,
  onSubmit,
}: Props) {
  const [amount, setAmount] = useState(prefillAmount ? String(outstandingBalance) : "");
  // True while `amount` reflects the pre-filled balance (adjusted for
  // discount), rather than something the user typed themselves — governs
  // whether changing the discount keeps auto-subtracting from the amount.
  const [isAmountAutoSet, setIsAmountAutoSet] = useState(prefillAmount);
  const [isDiscountOpen, setIsDiscountOpen] = useState(false);
  const [discount, setDiscount] = useState("");
  const [createNewDraft, setCreateNewDraft] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [step, setStep] = useState<NotifyStep>("amount");

  const isDiscountOnly = !!allowDiscountOnly && (Number(discount) || 0) > 0 && !Number(amount);

  const { isArmed, isCoolingDown, trigger, disarm } = useConfirmArmedAction(() => {
    if (isDiscountOnly) submitPayment(false);
    else setStep("confirmNotify");
  });

  const parsedDiscountValue = Number(discount) || 0;
  const maxPayable = Math.max(outstandingBalance - parsedDiscountValue, 0);
  const parsedAmountValue = Number(amount);
  const isAmountOverMax = !!amount && !Number.isNaN(parsedAmountValue) && parsedAmountValue > maxPayable;

  function handleConfirmClick() {
    if (isSaving) return;
    const parsed = Number(amount);
    if (!isDiscountOnly && (!parsed || parsed <= 0)) {
      setValidationError(allowDiscountOnly ? "Enter an amount or a discount" : "Enter a valid amount");
      return;
    }
    if (discount && (Number(discount) < 0 || Number.isNaN(Number(discount)))) {
      setValidationError("Enter a valid discount");
      return;
    }
    if (Number(discount) > outstandingBalance) {
      setValidationError(`Discount cannot exceed ${currency(outstandingBalance)}`);
      return;
    }
    if (parsed > maxPayable) {
      setValidationError(`Amount cannot exceed ${currency(maxPayable)}`);
      return;
    }
    setValidationError(null);
    trigger();
  }

  function submitPayment(notify: boolean, notifyContactIds?: string[]) {
    const parsedDiscount = Number(discount);
    onSubmit(
      Number(amount) || 0,
      parsedDiscount > 0 ? parsedDiscount : undefined,
      !!itemsToSplitCount && createNewDraft,
      notify,
      notifyContactIds,
    );
  }

  function handleYesNotify() {
    const contacts = getContactList(customer);
    if (contacts.length > 1) {
      setStep("pickContact");
      return;
    }
    const primaryId = getPrimaryContact(customer)?.contact_person_id;
    submitPayment(true, primaryId ? [primaryId] : undefined);
  }

  if (step === "pickContact") {
    return (
      <NotifyContactModal
        customer={customer}
        isSaving={isSaving}
        error={submitError}
        onCancel={onCancel}
        onConfirm={(contactPersonIds) => submitPayment(true, contactPersonIds)}
      />
    );
  }

  if (step === "confirmNotify") {
    return (
      <div className="modal-overlay">
        <div className="modal-overlay__backdrop" onClick={onCancel} />
        <div className="modal">
          <div className="modal__title">Notify Customer?</div>
          <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
            Send a WhatsApp notification about this payment?
          </div>
          {submitError && <div className="form-error">{submitError}</div>}
          <div className="invoice-details__actions" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="btn btn--secondary"
              disabled={isSaving}
              onClick={() => submitPayment(false)}
            >
              {isSaving ? "Saving..." : "No, don't notify"}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={isSaving}
              onClick={handleYesNotify}
            >
              {isSaving ? "Saving..." : "Yes, notify"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-overlay">
      <div className="modal-overlay__backdrop" onClick={onCancel} />
      <div className="modal">
        <div className="modal__title">Record Payment</div>
        <div className="invoice-details__summary-row">{title}</div>
        <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
          Outstanding balance: {currency(outstandingBalance)}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="payment-amount">
            Amount received
          </label>
          <input
            id="payment-amount"
            type="number"
            inputMode="decimal"
            step="0.01"
            className="input"
            style={isAmountOverMax ? { borderColor: "var(--color-danger, #d92d20)", color: "var(--color-danger, #d92d20)" } : undefined}
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setIsAmountAutoSet(false);
              disarm();
            }}
          />
        </div>
        {allowDiscount && (
          <div className="field" style={{ marginTop: 4 }}>
            <button
              type="button"
              className="link-btn"
              style={{ display: "flex", alignItems: "center", gap: 4, textDecoration: "none" }}
              onClick={() => setIsDiscountOpen((prev) => !prev)}
            >
              {isDiscountOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Add discount
            </button>
            {isDiscountOpen && (
              <input
                id="payment-discount"
                type="number"
                inputMode="decimal"
                step="0.01"
                className="input"
                style={{ marginTop: 6 }}
                placeholder="Discount amount (optional)"
                value={discount}
                onChange={(e) => {
                  const nextDiscount = e.target.value;
                  // Only auto-subtract while the amount still reflects the
                  // pre-filled balance — once the user has manually typed a
                  // different (e.g. partial) amount, leave it alone.
                  if (isAmountAutoSet) {
                    const nextDiscountValue = Number(nextDiscount) || 0;
                    setAmount(String(Math.max(outstandingBalance - nextDiscountValue, 0)));
                  }
                  setDiscount(nextDiscount);
                  disarm();
                }}
              />
            )}
          </div>
        )}
        {!!itemsToSplitCount && (
          <label className="field" style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={createNewDraft}
              onChange={(e) => {
                setCreateNewDraft(e.target.checked);
                disarm();
              }}
            />
            <span className="field-label" style={{ margin: 0 }}>
              Create a new draft for the {itemsToSplitCount} unselected item{itemsToSplitCount === 1 ? "" : "s"}
            </span>
          </label>
        )}
        {(isAmountOverMax ? `Amount cannot exceed ${currency(maxPayable)}` : validationError || submitError) && (
          <div className="form-error">
            {isAmountOverMax ? `Amount cannot exceed ${currency(maxPayable)}` : validationError || submitError}
          </div>
        )}
        <div className="invoice-details__actions" style={{ marginTop: 14 }}>
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${isArmed ? "btn--primary" : "btn--secondary"}`}
            disabled={isSaving || isCoolingDown || isAmountOverMax}
            onClick={handleConfirmClick}
          >
            {isSaving
              ? "Saving..."
              : isCoolingDown
                ? "Wait..."
                : isArmed
                  ? "Click again to confirm"
                  : isDiscountOnly
                    ? "Save discount"
                    : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
