import { CustomerDatabaseService } from './customer-database.service';

describe('CustomerDatabaseService exact caller matching', () => {
  const build = (rows: unknown[]) => {
    const find = jest.fn().mockReturnValue({ limit: () => ({ lean: () => Promise.resolve(rows) }) });
    const model = { find } as never;
    return { find, service: new CustomerDatabaseService(model, model, model, model, model) };
  };

  it('matches a registration exactly, ignoring case, spaces and dashes', async () => {
    const { find, service } = build([
      { customer_id: 'A', vehicles: [{ rego: 'RW-112' }] },
      { customer_id: 'B', vehicles: [{ rego: 'RW1123' }] },
    ]);
    const result = await service.findCustomersByExactRego('r w 1 1 2');
    expect(result.map((c) => c.customer_id)).toEqual(['A']);
    const pattern = new RegExp(find.mock.calls[0][0]['vehicles.rego'].$regex, 'i');
    expect(pattern.test('RW112')).toBe(true);
    expect(pattern.test('RW1123')).toBe(false);
    expect(pattern.test('XRW112')).toBe(false);
  });

  it('never searches for an empty or oversized registration', async () => {
    const { find, service } = build([]);
    expect(await service.findCustomersByExactRego(' - ')).toEqual([]);
    expect(await service.findCustomersByExactRego('ABCDEFGHIJK')).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('identifies a caller only by an exact, unshared phone number', async () => {
    const one = build([{ customer_id: 'A' }]);
    expect(await one.service.findCustomerIdByExactPhone('0412 411 265')).toBe('A');
    expect(one.find.mock.calls[0][0]).toEqual({ $or: [{ mobile: '+61412411265' }, { landline: '+61412411265' }] });

    const shared = build([{ customer_id: 'A' }, { customer_id: 'B' }]);
    expect(await shared.service.findCustomerIdByExactPhone('0412411265')).toBeNull();

    const partial = build([{ customer_id: 'A' }]);
    expect(await partial.service.findCustomerIdByExactPhone('412000')).toBeNull();
    expect(await partial.service.findCustomerIdByExactPhone('')).toBeNull();
    expect(partial.find).not.toHaveBeenCalled();
  });
});
