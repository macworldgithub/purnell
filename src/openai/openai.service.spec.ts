import { OpenAiService } from './openai.service';
import { PentanaService } from '../pentana/pentana.service';
import { CustomerDatabaseService } from '../customer-database/customer-database.service';

interface VerificationResult {
  verified: boolean;
  message?: string;
  customer?: {
    customer_id: string;
    customer_name: string;
  };
}

describe('OpenAiService caller verification by registration', () => {
  const person = (customer_id: string, customer_name: string, preferred_name: string, rego: string) =>
    ({ customer_id, customer_name, preferred_name, mobile: '+61400000000', landline: null, vehicles: [{ rego }] });
  const renee = person('11598', 'RENEE SAUVONNET', 'RENEE', 'RW112');
  const company = person('45438', 'CONSTRUCTION MACHINERY AUSTRALIA PTY LIMITED', '', 'KLP');
  const sharedA = person('1', 'ANNA LEE', 'ANNA', 'DUP1');
  const sharedB = person('2', 'BEN LEE', 'BEN', 'DUP1');
  const setup = (byPlate: Record<string, ReturnType<typeof person>[]>) => {
    const everyone = Object.values(byPlate).flat();
    const db = {
      findCustomersByExactRego: jest.fn(async (r: string) => byPlate[r.toUpperCase().replace(/[^A-Z0-9]/g, '')] || []),
      getFullCustomerProfile: jest.fn(async (id: string) => {
        const customer = everyone.find((c) => c.customer_id === id);
        return customer ? { customer, repair_orders: [], service_bookings: [], parts_orders: [], authorised_contacts: null } : null;
      }),
    };
    const service = new OpenAiService({} as PentanaService, db as unknown as CustomerDatabaseService);
    const verify = async (args: Record<string, unknown>) =>
      JSON.parse(await service.executeToolCall('verifyPentanaCustomer', args)) as VerificationResult & { status?: string };
    return { db, verify };
  };
  const plates = { RW112: [renee], KLP: [company], DUP1: [sharedA, sharedB] };

  it('verifies a caller by registration alone', async () => {
    const result = await setup(plates).verify({ registration: 'R W 1 1 2' });
    expect(result.verified).toBe(true);
    expect(result.customer?.customer_id).toBe('11598');
  });

  it('verifies a caller by first name and registration, ignoring case', async () => {
    const { verify } = setup(plates);
    expect((await verify({ firstName: 'renee', registration: 'RW112' })).verified).toBe(true);
    expect((await verify({ customerName: 'Renee Sauvonnet', registration: 'RW112' })).verified).toBe(true);
  });

  it('rejects a wrong first name without revealing the record', async () => {
    const result = await setup(plates).verify({ firstName: 'Mark', registration: 'RW112' });
    expect(result.verified).toBe(false);
    expect(result.status).toBe('not_found');
    expect(JSON.stringify(result)).not.toMatch(/RENEE|SAUVONNET|11598|RW112/i);
  });

  it('rejects an unknown or partial registration', async () => {
    const { verify } = setup(plates);
    expect((await verify({ registration: 'RW11' })).verified).toBe(false);
    expect((await verify({ registration: 'ZZZ999' })).status).toBe('not_found');
  });

  it('asks for a first name when a registration belongs to more than one account', async () => {
    const { verify } = setup(plates);
    const first = await verify({ registration: 'DUP1' });
    expect(first.verified).toBe(false);
    expect(first.status).toBe('needs_first_name');
    expect(JSON.stringify(first)).not.toMatch(/ANNA|BEN/);
    const chosen = await verify({ firstName: 'Ben', registration: 'DUP1' });
    expect(chosen.verified).toBe(true);
    expect(chosen.customer?.customer_id).toBe('2');
    expect((await verify({ firstName: 'Carl', registration: 'DUP1' })).verified).toBe(false);
  });

  it('verifies company accounts by registration, whatever first name is given', async () => {
    const { verify } = setup(plates);
    expect((await verify({ registration: 'KLP' })).verified).toBe(true);
    expect((await verify({ firstName: 'John', registration: 'KLP' })).verified).toBe(true);
  });

  it('asks for a registration when none is given', async () => {
    const { db, verify } = setup(plates);
    const result = await verify({ firstName: 'Renee' });
    expect(result.verified).toBe(false);
    expect(result.status).toBe('needs_registration');
    expect(db.findCustomersByExactRego).not.toHaveBeenCalled();
  });
});
