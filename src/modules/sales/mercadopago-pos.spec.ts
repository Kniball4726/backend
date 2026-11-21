import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { MercadoPagoPosService } from './services/mercadopago-pos.service';

describe('MercadoPagoPosService (Cobros QR en POS)', () => {
  const originalWebhookEnv = process.env.MERCADOPAGO_WEBHOOK_URL;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalWebhookEnv === undefined) {
      delete process.env.MERCADOPAGO_WEBHOOK_URL;
    } else {
      process.env.MERCADOPAGO_WEBHOOK_URL = originalWebhookEnv;
    }
  });

  it('debe devolver isAvailable=false cuando Mercado Pago está deshabilitado o sin token', async () => {
    const mockSettings = {
      resolveIntegrationSettings: jest.fn().mockResolvedValue({
        isEnabled: false,
        isSandbox: true,
        accessToken: null,
      }),
    };

    const service = new MercadoPagoPosService(mockSettings as any);
    const res = await service.createQrOrder({
      totalPesos: 1500,
      externalReference: 'MP-POS-TEST-1',
    });

    expect(res).toMatchObject({
      isAvailable: false,
      status: 'disabled',
      externalReference: 'MP-POS-TEST-1',
    });
  });

  it('debe usar credenciales de la empresa (multi-tenant) y sandbox_init_point en modo Sandbox', async () => {
    const companyId = new Types.ObjectId().toString();
    process.env.MERCADOPAGO_WEBHOOK_URL = 'https://api.miempresa.test/webhook';

    const mockSettings = {
      resolveIntegrationSettings: jest.fn().mockResolvedValue({
        isEnabled: true,
        isSandbox: true,
        accessToken: 'TEST-123456-sandbox-token',
      }),
    };

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        init_point: 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=1',
        sandbox_init_point: 'https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=1',
      }),
    } as Response);

    const service = new MercadoPagoPosService(mockSettings as any);
    const res = await service.createQrOrder({
      totalPesos: 2499.9,
      title: 'Whey Protein',
      externalReference: 'MP-POS-SBX-1',
      cashierBranch: 'CARRERAS',
      cashierName: 'Daniel',
      companyId,
    });

    expect(mockSettings.resolveIntegrationSettings).toHaveBeenCalledWith(
      'mercadoPago',
      companyId,
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.mercadopago.com/checkout/preferences',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer TEST-123456-sandbox-token',
        }),
      }),
    );

    const sentBody = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    expect(sentBody.notification_url).toBe('https://api.miempresa.test/webhook');
    expect(sentBody.metadata.companyId).toBe(companyId);

    expect(res.isAvailable).toBe(true);
    expect(res.status).toBe('pending');
    expect(res.initPoint).toContain('sandbox.mercadopago.com.ar');
    expect(res.qrImageUrl).toContain(encodeURIComponent(res.initPoint!));
  });

  it('debe lanzar BadRequestException cuando Mercado Pago rechaza la creación de preferencia', async () => {
    const mockSettings = {
      resolveIntegrationSettings: jest.fn().mockResolvedValue({
        isEnabled: true,
        isSandbox: true,
        accessToken: 'TEST-invalid',
      }),
    };

    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Invalid access token' }),
    } as Response);

    const service = new MercadoPagoPosService(mockSettings as any);
    await expect(
      service.createQrOrder({
        totalPesos: 1000,
        externalReference: 'MP-POS-ERR-1',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('checkPaymentStatus debe detectar pago aprobado y pasar companyId al resolver credenciales', async () => {
    const companyId = new Types.ObjectId().toString();
    const mockSettings = {
      resolveIntegrationSettings: jest.fn().mockResolvedValue({
        isEnabled: true,
        isSandbox: true,
        accessToken: 'TEST-token-ok',
      }),
    };

    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          { id: 987654321, status: 'rejected' },
          {
            id: 123456789,
            status: 'approved',
            payment_method_id: 'account_money',
            transaction_amount: 2499.9,
            date_approved: '2026-11-20T20:00:00.000-03:00',
          },
        ],
      }),
    } as Response);

    const service = new MercadoPagoPosService(mockSettings as any);
    const status = await service.checkPaymentStatus('MP-POS-SBX-1', companyId);

    expect(mockSettings.resolveIntegrationSettings).toHaveBeenCalledWith(
      'mercadoPago',
      companyId,
    );
    expect(status).toEqual({
      isPaid: true,
      status: 'approved',
      paymentId: '123456789',
      paymentMethodId: 'account_money',
      amount: 2499.9,
      dateApproved: '2026-11-20T20:00:00.000-03:00',
    });
  });

  it('checkPaymentStatus debe devolver pending ante respuesta HTTP no-OK sin lanzar excepción', async () => {
    const mockSettings = {
      resolveIntegrationSettings: jest.fn().mockResolvedValue({
        isEnabled: true,
        isSandbox: true,
        accessToken: 'TEST-token-ok',
      }),
    };

    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ message: 'Internal error' }),
    } as Response);

    const service = new MercadoPagoPosService(mockSettings as any);
    const status = await service.checkPaymentStatus('MP-POS-ERR-2');
    expect(status).toEqual({ isPaid: false, status: 'pending' });
  });
});
