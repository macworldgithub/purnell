import { Test, TestingModule } from '@nestjs/testing';
import { CustomerDatabaseService, FullCustomerProfile } from '../customer-database/customer-database.service';
import { OpenAiService } from '../openai/openai.service';
import { VoiceAgentService } from './voice-agent.service';

describe('VoiceAgentService GPT-Live backend', () => {
  let service: VoiceAgentService;
  let customerDatabase: { getFullCustomerProfile: any; findCustomerIdByExactPhone: any };
  let openAi: { generateResponse: any; beginAppointmentRequestTurn: any };

  beforeEach(async () => {
    customerDatabase = { getFullCustomerProfile: jest.fn(), findCustomerIdByExactPhone: jest.fn().mockResolvedValue(null) };
    openAi = {
      beginAppointmentRequestTurn: jest.fn(),
      generateResponse: jest.fn().mockResolvedValue({
        text: 'I can help with that.',
        toolLogs: [],
        timings: { totalMs: 20, iterations: 1, llmCallsMs: [20], toolCalls: [] },
      }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VoiceAgentService,
        { provide: CustomerDatabaseService, useValue: customerDatabase },
        { provide: OpenAiService, useValue: openAi },
      ],
    }).compile();
    service = module.get(VoiceAgentService);
  });

  it('greets a caller whose number exactly matches a customer record', async () => {
    customerDatabase.findCustomerIdByExactPhone.mockResolvedValue('C9');
    customerDatabase.getFullCustomerProfile.mockResolvedValue({
      customer: { customer_id: 'C9', customer_name: 'Jordan Lee', preferred_name: 'Jordan' },
    } as unknown as FullCustomerProfile);

    const context = await service.getLiveCallerContext('0412000006');

    expect(context.callerKnown).toBe(true);
    expect(context.customerId).toBe('C9');
    expect(context.greeting).toContain('Jordan');
    expect(customerDatabase.findCustomerIdByExactPhone).toHaveBeenCalledWith('0412000006');
    expect(customerDatabase.getFullCustomerProfile).toHaveBeenCalledWith('C9');
  });

  it('never looks a caller up by a partial phone number', async () => {
    const context = await service.getLiveCallerContext('412000');
    expect(context.callerKnown).toBe(false);
    expect(customerDatabase.getFullCustomerProfile).not.toHaveBeenCalled();
  });

  it('asks an unknown caller for registration details to verify their account', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue(null);

    const context = await service.getLiveCallerContext('');

    expect(context.callerKnown).toBe(false);
    expect(context.greeting).toContain('Our voice service is for registered customers');
    expect(context.greeting).toContain('May I have your first name and your vehicle registration');
    expect(context.greeting).not.toMatch(/full name|surname/i);
  });

  it('keeps verification across follow-up requests using the server call token', async () => {
    const profile = {
      customer: { customer_id: 'C1', customer_name: 'Test Customer', vehicles: [] },
      repair_orders: [{ ro_number: 'L3521', vehicle_rego: 'KLP', status: 'OPEN', advisor: 'Kamal' }],
    };
    customerDatabase.getFullCustomerProfile.mockImplementation(async (key: string) => key === 'C1' ? profile : null);
    openAi.generateResponse.mockImplementation(async (_messages: unknown, _context: unknown, _id: unknown, verified: (id: string) => void) => {
      if (_id === 'C1') return { text: 'Your repair order is L 3 5 2 1.' };
      verified('C1');
      return { text: 'Untrusted free-form model answer' };
    });
    const token = service.createCall('');
    const first = await service.processTextMessage('Test Customer KLP', [], '', token);
    const second = await service.processTextMessage('What is the repair order?', [], '', token);
    expect(first.text).toBe('Thanks, I’ve verified your account. How can I help?');
    expect(second.text).toContain('L 3 5 2 1');
    expect(openAi.generateResponse).toHaveBeenCalledTimes(2);
    expect(openAi.generateResponse.mock.calls[1][2]).toBe('C1');
    await expect(service.processTextMessage('status', [], '', 'invalid')).rejects.toThrow('expired');
  });

  it('delegates a new booking for a different vehicle without appending repair details', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue({
      customer: { customer_id: 'C1', customer_name: 'Test Customer', vehicles: [] },
      repair_orders: [{ ro_number: 'L3521', vehicle_rego: 'KLP', status: 'OPEN', pentana_snapshot: '2026-10-26' }],
    });
    openAi.generateResponse.mockResolvedValueOnce({
      text: 'For tomorrow morning, would you like to speak with our Service team?',
    });
    const history = [{ role: 'user' as const, content: 'Can I book tomorrow morning?' }];
    customerDatabase.findCustomerIdByExactPhone.mockResolvedValue('C1');
    const result = await service.processTextMessage('It is for a different vehicle.', history, '0412000006');

    expect(result.text).toBe('For tomorrow morning, would you like to speak with our Service team?');
    expect(openAi.generateResponse).toHaveBeenCalledWith(
      [...history, { role: 'user', content: 'It is for a different vehicle.' }],
      expect.stringContaining('"snapshotDate":"2026-10-26"'),
      'C1',
      expect.any(Function),
      undefined,
    );
  });

  it('advances request confirmation state even when a recorded appointment uses the direct answer', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue({ customer: { customer_id: 'C1', customer_name: 'Test Customer', vehicles: [{ rego: 'TEST01' }] }, service_bookings: [{ booking_id: '123', vehicle_rego: 'TEST01', date: '27/11/2026', time: '09:00', job_type: 'Service' }] });
    const token = service.createCall('0400000001', 'C1');
    const result = await service.processTextMessage('What is my recorded appointment?', [], '', token);
    expect(result.text).toContain('27 November 2026');
    expect(result.text).not.toContain('1 2 3');
    expect(openAi.generateResponse).not.toHaveBeenCalled();
    expect(openAi.beginAppointmentRequestTurn).toHaveBeenCalledWith(expect.objectContaining({ callId: token, callerText: 'What is my recorded appointment?' }), 'C1');
  });
  it('does not intercept verified requests for new appointment availability', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue({
      customer: { customer_id: 'C1', customer_name: 'Test Customer', vehicles: [{ rego: 'TEST01' }] },
      repair_orders: [], service_bookings: [],
    });
    openAi.generateResponse.mockResolvedValue({ text: 'Recorded daily capacity is available for the checked date.' });
    const token = service.createCall('0412000006', 'C1');
    const answer = await service.processTextMessage('Can I book a new appointment tomorrow?', [], '', token);
    expect(answer.text).toContain('Recorded daily capacity');
    expect(openAi.generateResponse).toHaveBeenCalledWith(
      expect.any(Array), expect.any(String), 'C1', expect.any(Function),
      expect.objectContaining({ callId: token, callerText: 'Can I book a new appointment tomorrow?' }),
    );
  });

  it('tells an unverified caller only the verification outcome', async () => {
    openAi.generateResponse.mockResolvedValue({
      text: 'Untrusted model text mentioning another customer',
      verification: { status: 'needs_first_name', message: 'Thanks. Could I also have your first name, please?' },
    });
    const token = service.createCall('');
    const result = await service.processTextMessage('It is D U P 1', [], '', token);
    expect(result.text).toBe('Thanks. Could I also have your first name, please?');
  });

  it('does not identify a call from its number unless the call was bound at start', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue({ customer: { customer_id: 'C1', customer_name: 'Test', vehicles: [] } });
    const token = service.createCall('0412000006');
    await service.processTextMessage('Is my car ready?', [], '0412000006', token);
    expect(customerDatabase.getFullCustomerProfile).not.toHaveBeenCalled();
    expect(openAi.generateResponse.mock.calls[0][2]).toBeUndefined();
  });

  it('delegates text to the configured reasoning model without generating speech', async () => {
    customerDatabase.getFullCustomerProfile.mockResolvedValue(null);

    const result = await service.processTextMessage('Can I check an appointment?', [], '');

    expect(result.text).toContain('vehicle registration');
    expect(result.timings.llmTotalMs).toEqual(expect.any(Number));
    expect(openAi.generateResponse).toHaveBeenCalledTimes(1);
  });
});
