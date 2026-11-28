export interface CreateQrOrderParams {
  totalPesos: number;
  title?: string;
  externalReference: string;
  cashierBranch?: string;
  cashierName?: string;
  companyId?: string | null;
}

export interface QrOrderResult {
  isAvailable: boolean;
  message?: string;
  externalReference: string;
  qrData?: string;
  qrImageUrl?: string;
  initPoint?: string;
  status: 'pending' | 'approved' | 'rejected' | 'disabled';
}

export interface ApprovedWebhookPayment {
  paymentId: string;
  externalReference: string;
  status: string;
  paymentMethodId?: string;
  amount?: number;
  dateApproved?: string;
  recordedAt: number;
}
