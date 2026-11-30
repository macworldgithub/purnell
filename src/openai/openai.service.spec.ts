import { OpenAiService, answersRegistrationQuestion, plateFromCallerText, spokenPlate } from './openai.service';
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

  it('never lets a misheard first name block a correct single-owner registration', async () => {
    const { verify } = setup(plates);
    for (const firstName of ['Rene', 'Renée', 'Renae', 'Mark']) {
      expect((await verify({ firstName, registration: 'RW112' })).customer?.customer_id).toBe('11598');
    }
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
    expect((await verify({ firstName: 'Benn', registration: 'DUP1' })).customer?.customer_id).toBe('2');
    const wrong = await verify({ firstName: 'Carl', registration: 'DUP1' });
    expect(wrong.verified).toBe(false);
    expect(wrong.status).toBe('not_found');
    expect(JSON.stringify(wrong)).not.toMatch(/ANNA|BEN|DUP1/);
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

describe('answersRegistrationQuestion', () => {
  const asked = [{ role: 'assistant', content: 'May I have your first name and your vehicle registration, please?' }];
  it('treats digits or spelled-out letters after a registration question as a plate', async () => {
    expect(answersRegistrationQuestion(asked, '1943')).toBe(true);
    expect(answersRegistrationQuestion(asked, 'K L P')).toBe(true);
    expect(answersRegistrationQuestion(asked, 'Renee, R W 1 1 2')).toBe(true);
  });
  it('does not force a check for ordinary speech or when no registration was asked for', async () => {
    expect(answersRegistrationQuestion(asked, 'Hello there')).toBe(false);
    expect(answersRegistrationQuestion(asked, 'Renee')).toBe(false);
    expect(answersRegistrationQuestion([{ role: 'assistant', content: 'How can I help?' }], '1943')).toBe(false);
  });
});

describe('spokenPlate', () => {
  it('turns spoken plates into the written form', () => {
    expect(spokenPlate('R W one one two')).toBe('RW112');
    expect(spokenPlate('romeo whiskey 1 1 2')).toBe('RW112');
    expect(spokenPlate('C-A-R six one Z')).toBe('CAR61Z');
    expect(spokenPlate('N B W double seven M')).toBe('NBW77M');
    expect(spokenPlate('KLP')).toBe('KLP');
    expect(spokenPlate('1943')).toBe('1943');
  });
});

describe('plates said with "double"', () => {
  it('reads the plate from what the caller actually said', () => {
    expect(spokenPlate('RW Double1 2')).toBe('RW112');
    expect(spokenPlate('RW double 1 2')).toBe('RW112');
    expect(plateFromCallerText('Renee, RW double 1 2', 'Renee')).toBe('RW112');
    expect(plateFromCallerText("My rego is R W double one two")).toBe('RW112');
    expect(plateFromCallerText("It's KLP")).toBe('KLP');
    expect(answersRegistrationQuestion([{ role: 'assistant', content: 'And your vehicle registration?' }], 'RW double one, two')).toBe(true);
  });
});
