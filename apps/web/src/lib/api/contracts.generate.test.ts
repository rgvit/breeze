import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '../../stores/auth';
import { generateContractInvoice } from './contracts';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

describe('generateContractInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
  });

  it('keeps regular generation unchanged', () => {
    void generateContractInvoice('contract-1');
    expect(fetchWithAuth).toHaveBeenCalledExactlyOnceWith('/contracts/contract-1/generate', { method: 'POST' });
  });

  it('opts into generation of exactly the confirmed next billing date', () => {
    void generateContractInvoice('contract-1', '2026-12-20');
    expect(fetchWithAuth).toHaveBeenCalledExactlyOnceWith('/contracts/contract-1/generate?earlyBillingAt=2026-12-20', { method: 'POST' });
  });
});
