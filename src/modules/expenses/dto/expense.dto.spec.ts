import { ListExpensesSchema } from './expense.dto';

describe('ListExpensesSchema status filter', () => {
  it('accepts one status, a comma-separated list, and none', () => {
    expect(ListExpensesSchema.parse({ status: 'approved' }).status).toEqual(['approved']);
    expect(ListExpensesSchema.parse({ status: 'draft,submitted,refused' }).status).toEqual(['draft', 'submitted', 'refused']);
    expect(ListExpensesSchema.parse({ status: ' draft , refused ' }).status).toEqual(['draft', 'refused']);
    expect(ListExpensesSchema.parse({}).status).toBeUndefined();
  });

  it.each([['paid'], ['approved,paid'], [''], [',']])('rejects %j', (status) => {
    expect(ListExpensesSchema.safeParse({ status }).success).toBe(false);
  });
});
