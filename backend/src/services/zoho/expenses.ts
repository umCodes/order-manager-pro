import { ENV } from "../../constants/env.js"
import { ZohoApi, incrementZohoRequestCount } from "./client.js"
import { getCache, setTTLCache } from "../../utils/cache.js"
import { daysAgoInBusinessTimezone } from "../../utils/businessDate.js"

/**
 * Expenses recorded in Zoho Invoice (`/expenses`). Each one is an amount, a
 * date, an expense category (Zoho calls it the expense "account":
 * `account_id` / `account_name`), an optional note, and one receipt image —
 * the proof of what was spent.
 */

const ZOHO_BASE = "https://www.zohoapis.com/invoice/v3"

/** Receipts Zoho accepts; the app sends a phone photo, shrunk to a JPEG first. */
export const RECEIPT_TYPES: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/bmp": "bmp",
    "application/pdf": "pdf",
}
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024

export type ExpenseCategory = { account_id: string; account_name: string }

export type Expense = {
    expense_id: string
    date: string
    amount: number
    account_id: string
    account_name: string
    description: string
    has_receipt: boolean
}

type ZohoExpense = {
    expense_id: string
    date: string
    total?: number | string
    amount?: number | string
    account_id?: string
    account_name?: string
    description?: string
    receipt_name?: string
    has_attachment?: boolean
    documents?: unknown[]
    status?: string
}

function throwIfFailed(data: any, fallback: string) {
    if (typeof data?.code === "number" && data.code !== 0) throw new Error(data.message ?? fallback)
}

function toExpense(expense: ZohoExpense): Expense {
    return {
        expense_id: String(expense.expense_id),
        date: expense.date,
        amount: Number(expense.total ?? expense.amount ?? 0),
        account_id: String(expense.account_id ?? ""),
        account_name: expense.account_name ?? "",
        description: expense.description ?? "",
        has_receipt: !!(expense.receipt_name || expense.has_attachment || expense.documents?.length),
    }
}

const CATEGORIES_CACHE_KEY = "expense-categories"
const CATEGORIES_TTL_SECONDS = 60 * 60

/**
 * The expense categories to choose from. Zoho Invoice keeps them as expense
 * accounts; they're read from the chart of accounts, else the expense
 * categories list, else (if neither answers for this organization) gathered
 * from the past year's expenses, so the picker always has what's been used.
 */
export async function ZohoGetExpenseCategories(accessToken: string, force = false): Promise<ExpenseCategory[]> {
    const cached = getCache(CATEGORIES_CACHE_KEY) as ExpenseCategory[] | undefined
    if (cached && !force) return cached

    const attempts: Array<() => Promise<ExpenseCategory[]>> = [
        async () => {
            const data = await ZohoApi("chartofaccounts?filter_by=AccountType.Expense", accessToken)
            throwIfFailed(data, "No chart of accounts")
            return (data.chartofaccounts ?? [])
                .filter((account: any) => account.is_active !== false)
                .map((account: any) => ({ account_id: String(account.account_id), account_name: String(account.account_name) }))
        },
        async () => {
            const data = await ZohoApi("expensecategories", accessToken)
            throwIfFailed(data, "No expense categories")
            const list = data.expense_categories ?? data.expensecategories ?? data.categories ?? []
            return list
                .filter((category: any) => category.is_active !== false && category.status !== "inactive")
                .map((category: any) => ({
                    account_id: String(category.account_id ?? category.category_id),
                    account_name: String(category.account_name ?? category.category_name ?? category.name),
                }))
        },
        async () => {
            const expenses = await ZohoListExpenses(accessToken, daysAgoInBusinessTimezone(365))
            const byId = new Map<string, ExpenseCategory>()
            for (const expense of expenses) {
                if (expense.account_id) byId.set(expense.account_id, { account_id: expense.account_id, account_name: expense.account_name })
            }
            return [...byId.values()]
        },
    ]

    let categories: ExpenseCategory[] = []
    for (const attempt of attempts) {
        try {
            categories = await attempt()
            if (categories.length) break
        } catch (error) {
            console.warn("Expense categories lookup failed, trying the next way:", error instanceof Error ? error.message : error)
        }
    }
    categories.sort((a, b) => a.account_name.localeCompare(b.account_name))
    if (categories.length) setTTLCache(CATEGORIES_CACHE_KEY, categories, CATEGORIES_TTL_SECONDS)
    return categories
}

/** Expenses dated `from` or later, newest first (up to 200). */
export async function ZohoListExpenses(accessToken: string, from: string): Promise<Expense[]> {
    const data = await ZohoApi(
        `expenses?date_start=${from}&sort_column=date&sort_order=D&per_page=200`,
        accessToken,
    )
    throwIfFailed(data, "Failed to fetch expenses")
    return (data.expenses ?? [])
        .map((expense: ZohoExpense) => toExpense(expense))
        // Zoho may ignore date_start on some plans; filter here too.
        .filter((expense: Expense) => expense.date >= from)
}

export async function ZohoGetExpense(accessToken: string, expenseId: string): Promise<Expense> {
    const data = await ZohoApi(`expenses/${encodeURIComponent(expenseId)}`, accessToken)
    throwIfFailed(data, "Expense not found")
    return toExpense(data.expense)
}

export type ExpenseInput = { amount: number; account_id: string; date: string; description?: string }

export async function ZohoCreateExpense(accessToken: string, input: ExpenseInput): Promise<Expense> {
    const data = await ZohoApi("expenses", accessToken, "POST", {
        account_id: input.account_id,
        date: input.date,
        amount: input.amount,
        ...(input.description ? { description: input.description } : {}),
    })
    throwIfFailed(data, "Failed to record the expense")
    return toExpense(data.expense)
}

export async function ZohoUpdateExpense(accessToken: string, expenseId: string, input: ExpenseInput): Promise<Expense> {
    const data = await ZohoApi(`expenses/${encodeURIComponent(expenseId)}`, accessToken, "PUT", {
        account_id: input.account_id,
        date: input.date,
        amount: input.amount,
        description: input.description ?? "",
    })
    throwIfFailed(data, "Failed to update the expense")
    return toExpense(data.expense)
}

export async function ZohoDeleteExpense(accessToken: string, expenseId: string): Promise<void> {
    const data = await ZohoApi(`expenses/${encodeURIComponent(expenseId)}`, accessToken, "DELETE")
    throwIfFailed(data, "Failed to delete the expense")
}

async function zohoReceiptRequest(accessToken: string, expenseId: string, method: "POST" | "DELETE", body?: FormData) {
    const response = await fetch(`${ZOHO_BASE}/expenses/${encodeURIComponent(expenseId)}/receipt`, {
        method,
        headers: {
            "Authorization": accessToken,
            "X-com-zoho-invoice-organizationid": String(ENV.ORGANIZATION_ID),
        },
        ...(body ? { body } : {}),
    })
    const data = await response.json().catch(() => ({}))
    // Counted with the rest of the day's Zoho calls.
    await incrementZohoRequestCount()
    if (!response.ok || (typeof data?.code === "number" && data.code !== 0)) {
        throw new Error(data?.message ?? `Zoho receipt request failed (${response.status})`)
    }
    return data
}

/** Attaches the receipt to an expense, replacing the one it had. */
export async function ZohoAttachExpenseReceipt(accessToken: string, expenseId: string, file: Buffer, mimeType: string) {
    const extension = RECEIPT_TYPES[mimeType] ?? "jpg"
    const form = () => {
        const data = new FormData()
        data.append("receipt", new Blob([new Uint8Array(file)], { type: mimeType }), `receipt.${extension}`)
        return data
    }
    try {
        await zohoReceiptRequest(accessToken, expenseId, "POST", form())
    } catch {
        // Zoho may refuse a second receipt: take the old one off and try again.
        await zohoReceiptRequest(accessToken, expenseId, "DELETE").catch(() => undefined)
        await zohoReceiptRequest(accessToken, expenseId, "POST", form())
    }
}

/** The expense's receipt file, as Zoho serves it. */
export async function ZohoGetExpenseReceipt(accessToken: string, expenseId: string): Promise<{ buffer: Buffer; contentType: string }> {
    const response = await fetch(`${ZOHO_BASE}/expenses/${encodeURIComponent(expenseId)}/receipt`, {
        headers: {
            "Authorization": accessToken,
            "X-com-zoho-invoice-organizationid": String(ENV.ORGANIZATION_ID),
        },
    })
    await incrementZohoRequestCount()
    const contentType = response.headers.get("content-type") ?? "application/octet-stream"
    if (!response.ok || contentType.includes("application/json")) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data?.message ?? "This expense has no receipt")
    }
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType }
}
