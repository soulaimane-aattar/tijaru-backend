import { z } from 'zod';

import { EXPENSE_LEVEL_INPUTS, ROLE_IDS } from '../../../domain/permissions';

const RoleEnum = z.enum(ROLE_IDS);

/** `null`/omitted = every module the business has; array = only these (owner-assigned allow-list). */
const ModulesField = z.array(z.string().min(1).max(40)).max(40).nullable();

/** Per-service level (see MODULE_LEVEL_DEFS). Omitted service = role defaults; owners cannot be levelled. */
const ModuleLevelsField = z.object({ expenses: z.enum(EXPENSE_LEVEL_INPUTS).optional() }).strict();

export const CreateUserSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  phone: z.string().optional(),
  password: z.string().min(8),
  role: RoleEnum,
  warehouseIds: z.array(z.string().cuid()).default([]),
  modules: ModulesField.optional(),
  moduleLevels: ModuleLevelsField.optional(),
});
export type CreateUserInput = z.infer<typeof CreateUserSchema>;

export const UpdateUserSchema = z
  .object({
    name: z.string().min(1).max(120),
    email: z.string().email(),
    phone: z.string().optional(),
    password: z.string().min(8),
    role: RoleEnum,
    active: z.boolean(),
    warehouseIds: z.array(z.string().cuid()),
    modules: ModulesField,
    moduleLevels: ModuleLevelsField,
  })
  .partial();
export type UpdateUserInput = z.infer<typeof UpdateUserSchema>;
