const logFault = (event, fields = {}) => console.error(JSON.stringify({ event, ...fields }));

/**
 * Where customers send an IMPS / bank transfer. Read from BANK_TRANSFER_DETAILS
 * at deploy time, never from the repository: the repo is public and an account
 * number does not belong in it.
 *
 *   BANK_TRANSFER_DETAILS=ACCOUNT_HOLDER|BANK_NAME|ACCOUNT_NUMBER|IFSC
 *
 * Underscores in the holder and bank names become spaces (SAM parameter values
 * cannot contain spaces). Unset, or malformed, means bank transfer is switched
 * off: orders for it are refused rather than shown wrong details.
 *
 * @returns {{ holder: string, bank: string, account: string, ifsc: string } | null}
 */
export function bankTransferDetails(raw = process.env.BANK_TRANSFER_DETAILS) {
    if (!raw) return null;
    const parts = raw.split('|').map((p) => p.trim());
    const [holder, bank, account, ifsc] = parts;
    if (parts.length !== 4 || !holder || !bank || !/^\d{9,18}$/.test(account) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
        logFault('bank_transfer_details_invalid', { parts: parts.length });
        return null;
    }
    return { holder: holder.replace(/_/g, ' '), bank: bank.replace(/_/g, ' '), account, ifsc };
}

/** What the customer needs to pay one pending order: the account, the exact amount, and a reference. */
export function bankTransferInstructions(order) {
    const details = bankTransferDetails();
    if (!details) return null;
    return { ...details, amount: Number(order.total_amount), reference: order.id.slice(0, 8).toUpperCase() };
}
