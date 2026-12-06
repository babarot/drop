// The admin API (/api/*). Each resource has its own module under api/; this file only puts them
// together. The middleware in front of it (admin authentication, CSRF) is set up in src/app.ts
import { Hono } from 'hono'
import type { DropEnv } from '../backend/types'
import { folderRoutes } from './api/folders'
import { linkRoutes } from './api/links'
import { siteRoutes } from './api/sites'
import { tokenRoutes } from './api/tokens'
import { treeRoutes } from './api/tree'
import { versionRoutes } from './api/versions'

export const api = new Hono<DropEnv>()
  .route('/', siteRoutes)
  .route('/', treeRoutes)
  .route('/', versionRoutes)
  .route('/', linkRoutes)
  .route('/', folderRoutes)
  .route('/', tokenRoutes)
