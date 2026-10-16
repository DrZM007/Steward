/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Seeding for the collaboration stage's tests
 * (docs/superpowers/plans/2026-10-16-collaboration-stage.md): availability,
 * notifications and requests share one shape of organisation, so the helpers
 * live here rather than being copied into three files.
 *
 * Every helper that calls a public function expects to run inside an asUser
 * block whose caller holds the permission that function checks; the ones that
 * insert rows directly run as the owner, which withRollback starts as.
 */

import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';

/** Every key the collaboration tests need, for an organisation-wide administrator. */
export const ALL = [
  'view_reports',
  'manage_item_catalogue',
  'manage_locations',
  'receive_stock',
  'issue_stock',
  'transfer_within_site',
  'transfer_between_sites',
  'adjust_stock',
  'view_cross_department_availability',
  'raise_request',
  'approve_request',
];

type Code = { code?: string };
export const codeOf = (e: Error) => (e as Error & Code).code;

/** A new organisation with one member holding `permissions` organisation-wide. */
export async function newOrg(client: PoolClient, permissions: string[] = ALL) {
  const orgId = randomUUID();
  await client.query(`insert into public.organisations (id,name) values ($1,'Org')`, [orgId]);
  const userId = await addMember(client, orgId, permissions, null);
  return { orgId, userId };
}

/** A member of `orgId` holding `permissions`, organisation-wide or scoped to one location. */
export async function addMember(
  client: PoolClient,
  orgId: string,
  permissions: string[],
  scopeLocationId: string | null,
) {
  const userId = randomUUID();
  await client.query(
    `insert into public.memberships (org_id,user_id,is_active) values ($1,$2,true)`,
    [orgId, userId],
  );
  const { rows } = await client.query(
    `insert into public.roles (org_id,name,permissions)
     values ($1,$2,$3::public.permission_key[]) returning id`,
    [orgId, `Role ${userId.slice(0, 8)}`, permissions],
  );
  await client.query(
    `insert into public.role_assignments (org_id,user_id,role_id,scope_location_id)
     values ($1,$2,$3,$4)`,
    [orgId, userId, rows[0].id, scopeLocationId],
  );
  return userId;
}

export type Mode = 'quantity' | 'batch' | 'serial' | 'batch_and_serial';

/** An item with its own unit; discrete units refuse fractions. */
export async function seedItem(
  client: PoolClient,
  code: string,
  mode: Mode = 'quantity',
  options: { categoryId?: string | null; discrete?: boolean } = {},
) {
  const unit = await client.query(`select public.create_unit_of_measure($1,'Unit',$2) as id`, [
    `U-${code}`,
    options.discrete ?? false,
  ]);
  const item = await client.query(
    `select public.create_item($1,'Item',null,null,$2,$3,'{}'::jsonb,$4) as id`,
    [code, unit.rows[0].id, mode, options.categoryId ?? null],
  );
  return item.rows[0].id as string;
}

export async function seedSite(client: PoolClient, name: string) {
  const { rows } = await client.query(
    `select public.create_location(null,'site',$1,'Africa/Johannesburg') as id`,
    [name],
  );
  return rows[0].id as string;
}

export async function seedPlace(
  client: PoolClient,
  parent: string,
  name: string,
  kind: 'department' | 'storage' = 'department',
) {
  const { rows } = await client.query(
    `select public.create_location($1,$2::public.location_kind,$3,null) as id`,
    [parent, kind, name],
  );
  return rows[0].id as string;
}

export async function seedBatch(client: PoolClient, itemId: string, lot: string, expiry: string) {
  const { rows } = await client.query(`select public.create_batch($1,$2,$3::date,null) as id`, [
    itemId,
    lot,
    expiry,
  ]);
  return rows[0].id as string;
}

/** A purchase receipt of `quantity` into `locationId`. */
export async function receive(
  client: PoolClient,
  itemId: string,
  locationId: string,
  quantity: number,
  batchId: string | null = null,
  serialId: string | null = null,
) {
  const { rows } = await client.query(
    `select public.record_movement($1,null,$2,$3,'receipt','purchase',$4,$5,$6) as id`,
    [itemId, locationId, quantity, batchId, serialId, randomUUID()],
  );
  return rows[0].id as string;
}

/**
 * The organisation used by most collaboration tests, built by its
 * organisation-wide administrator: two sites; the first has a Lab, a Pharmacy
 * with a Fridge beneath it, and a Clinic; the second has a Ward.
 */
export async function seedTwoSites(client: PoolClient, tag: string) {
  const s1 = await seedSite(client, `Site A ${tag}`);
  const lab = await seedPlace(client, s1, 'Lab');
  const pharmacy = await seedPlace(client, s1, 'Pharmacy');
  const fridge = await seedPlace(client, pharmacy, 'Fridge', 'storage');
  const clinic = await seedPlace(client, s1, 'Clinic');
  const s2 = await seedSite(client, `Site B ${tag}`);
  const ward = await seedPlace(client, s2, 'Ward');
  return { s1, lab, pharmacy, fridge, clinic, s2, ward };
}
