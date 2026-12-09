import express, { Router } from "express";
import {
    MAX_RECEIPT_BYTES,
    createExpense,
    deleteExpense,
    getExpenseReceipt,
    listExpenseCategories,
    listExpenses,
    replaceExpenseReceipt,
    updateExpense,
} from "../controllers/expenses.controller.js";

export const expensesRouter = Router();

// Receipts come as raw bytes, so the JSON parser never touches the file.
const rawReceipt = express.raw({ type: "application/octet-stream", limit: MAX_RECEIPT_BYTES });

expensesRouter.get('/expenses', listExpenses);
expensesRouter.get('/expenses/categories', listExpenseCategories);
expensesRouter.post('/expenses', rawReceipt, createExpense);
expensesRouter.put('/expenses/:id', updateExpense);
expensesRouter.delete('/expenses/:id', deleteExpense);
expensesRouter.get('/expenses/:id/receipt', getExpenseReceipt);
expensesRouter.post('/expenses/:id/receipt', rawReceipt, replaceExpenseReceipt);
