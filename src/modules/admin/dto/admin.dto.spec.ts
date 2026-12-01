import { UpdateBusinessProfileSchema } from './admin.dto';

describe('UpdateBusinessProfileSchema', () => {
  it('accepts partial updates and null to clear', () => {
    expect(UpdateBusinessProfileSchema.safeParse({}).success).toBe(true);
    expect(UpdateBusinessProfileSchema.safeParse({ ice: '001512345000078', ifNum: '1234567', cnss: null }).success).toBe(true);
  });
  it.each([['ice', '123'], ['ice', '00151234500007a'], ['ifNum', '123456'], ['ifNum', '123456789']])('rejects bad %s %j', (k, v) => {
    expect(UpdateBusinessProfileSchema.safeParse({ [k]: v }).success).toBe(false);
  });
  it('rejects unknown keys (name/plan stay platform-owned)', () => {
    expect(UpdateBusinessProfileSchema.safeParse({ plan: 'pro' }).success).toBe(false);
    expect(UpdateBusinessProfileSchema.safeParse({ name: 'x' }).success).toBe(false);
  });
});
