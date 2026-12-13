import { error as logError } from '@/lib/logger';
/**
* Admin API Keys API Routes
* GET: lay danh sach keys
* POST: them key moi
* DELETE: xoa key
*
* SECURITY (audit 261213-wave2): every handler authenticates via the canonical
* requireAdminRole guard BEFORE any data access. GET previously called
* requireAdminRole() without the request, which could never resolve a session
* (the old no-arg fallback used empty headers/cookies) and 401'd every caller.
*/

import { NextRequest, NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth-guard'
import { getUserKeys, addApiKey, deleteApiKey } from '@/app/[locale]/admin/settings/api-keys/actions'

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' } as const

export async function GET(request: NextRequest) {
try {
const admin = await requireAdminRole(request)
if (!admin.authorized) {
return admin.response
}
const keys = await getUserKeys()
return NextResponse.json({ keys }, { headers: PRIVATE_NO_STORE })
} catch (error) {
logError('[Admin API Keys API] GET error:', error)
return NextResponse.json(
{ error: 'Khong the tai danh sach API keys' },
{ status: 500 }
)
}
}

export async function POST(request: NextRequest) {
try {
const admin = await requireAdminRole(request)
if (!admin.authorized) {
return admin.response
}
const formData = await request.formData()
const result = await addApiKey(formData)

if (!result.success) {
return NextResponse.json(
{ error: result.error || 'Khong them API key' },
{ status: 400 }
)
}

return NextResponse.json({ success: true }, { headers: PRIVATE_NO_STORE })
} catch (error) {
logError('[Admin API Keys API] POST error:', error)
return NextResponse.json(
{ error: 'Khong them API key' },
{ status: 500 }
)
}
}

export async function DELETE(request: NextRequest) {
try {
const admin = await requireAdminRole(request)
if (!admin.authorized) {
return admin.response
}
const { searchParams } = new URL(request.url)
const provider = searchParams.get('provider')

if (!provider) {
return NextResponse.json(
{ error: 'Thieu tham so provider' },
{ status: 400 }
)
}

const result = await deleteApiKey(provider)

if (!result.success) {
return NextResponse.json(
{ error: result.error || 'Khong xoa API key' },
{ status: 400 }
)
}

return NextResponse.json({ success: true }, { headers: PRIVATE_NO_STORE })
} catch (error) {
logError('[Admin API Keys API] DELETE error:', error)
return NextResponse.json(
{ error: 'Khong xoa API key' },
{ status: 500 }
)
}
}