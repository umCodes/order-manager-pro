import { Router } from "express";
import {
    getCustomers,
    getCustomerById,
    createCustomer,
    updateCustomer,
    setCustomerStatus,
    payCustomerBalance,
    getCustomerPayments,
    sendCustomerPaymentNotification,
    updateCustomerPayment,
    deleteCustomerPayment,
    resendPaymentChangeNotification,
    getCustomerDraftInvoices,
    getCustomerTransactions,
    getCustomerItemPrices,
    addCustomerContact,
    updateCustomerContact,
    deleteCustomerContact,
    markCustomerContactPrimary,
} from "../controllers/customers/index.js";

export const customersRouter = Router();

customersRouter.get('/customers', getCustomers);
customersRouter.post('/customers', createCustomer);
customersRouter.get('/customers/:id', getCustomerById);
customersRouter.put('/customers/:id', updateCustomer);
customersRouter.patch('/customers/:id/status', setCustomerStatus);
customersRouter.get('/customers/:id/invoices/drafts', getCustomerDraftInvoices);
customersRouter.get('/customers/:id/transactions', getCustomerTransactions);
customersRouter.get('/customers/:id/prices', getCustomerItemPrices);
customersRouter.get('/customers/:id/payments', getCustomerPayments);
customersRouter.post('/customers/:id/payments', payCustomerBalance);
customersRouter.post('/customers/:id/payments/:paymentId/notify', sendCustomerPaymentNotification);
customersRouter.patch('/customers/:id/payments/:paymentId', updateCustomerPayment);
customersRouter.delete('/customers/:id/payments/:paymentId', deleteCustomerPayment);
customersRouter.post('/customers/:id/payments/:paymentId/notify-change', resendPaymentChangeNotification);
customersRouter.post('/customers/:id/contacts', addCustomerContact);
customersRouter.put('/customers/:id/contacts/:contactId', updateCustomerContact);
customersRouter.delete('/customers/:id/contacts/:contactId', deleteCustomerContact);
customersRouter.post('/customers/:id/contacts/:contactId/primary', markCustomerContactPrimary);

