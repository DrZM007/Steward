-- Steward — Multi-Site Inventory Management System
-- Created by Dr Ziyaad Moolla
-- Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
-- Proprietary. Unauthorised use, reproduction, or distribution is prohibited.

-- Extensions and schema conventions.
--
-- ltree stores the materialised path on locations, making "everything at or
-- below this site" a single indexed query rather than a recursive walk.
-- pgcrypto provides gen_random_uuid() for primary keys.

create extension if not exists ltree with schema public;
create extension if not exists pgcrypto with schema public;

-- Internal objects live here: helper functions, and platform tables such as
-- the owner registry. Never exposed through the Data API, and no client role
-- is granted usage except where a specific function requires it.
create schema if not exists steward_private;

comment on schema steward_private is
  'Internal helper functions and platform tables. Client roles receive usage '
  'only where a specific function requires it, and never blanket access.';
