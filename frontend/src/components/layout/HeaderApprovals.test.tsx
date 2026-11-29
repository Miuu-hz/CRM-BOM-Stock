import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Header from './Header'
import ApprovalInbox from '../../pages/ApprovalInbox'
import api from '../../services/api'
import thJson from '../../i18n/locales/th/translation.json'
import type { ApprovalRequest } from '../../services/approval.service'

const mockNavigate = vi.fn()
let mockRole = 'ADMIN'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => mockNavigate }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, any>) => {
      const raw = key.split('.').reduce<any>((acc, p) => (acc && acc[p] !== undefined ? acc[p] : undefined), thJson)
      let out = typeof raw === 'string' ? raw : (opts?.defaultValue ?? key)
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k !== 'defaultValue') out = out.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v))
        }
      }
      return out
    },
  }),
}))

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', name: 'Test User', role: mockRole, email: 'test@example.com', tenant_id: 't1' },
    isMaster: mockRole === 'MASTER',
  }),
}))

vi.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}))

vi.mock('../../contexts/LanguageContext', () => ({
  useLanguage: () => ({ language: 'th', toggleLanguage: vi.fn() }),
}))

vi.mock('../../services/search', () => ({
  default: { search: vi.fn().mockResolvedValue({}) },
}))

vi.mock('../../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}))

const mockApi = api as unknown as {
  get: ReturnType<typeof vi.fn>
}

function makeReq(overrides: Partial<ApprovalRequest> & Pick<ApprovalRequest, 'id' | 'request_number' | 'status'>): ApprovalRequest {
  const nowIso = new Date().toISOString()
  return {
    module_type: 'purchase_order',
    reference_type: 'purchase_orders',
    reference_id: `ref-${overrides.id}`,
    requester_name: 'สมชาย',
    requester_role: 'USER',
    amount: 0,
    description: '',
    created_at: nowIso,
    ...overrides,
  }
}

function setupApiMock(opts: { pending?: ApprovalRequest[]; mine?: ApprovalRequest[] }) {
  mockApi.get.mockImplementation((url: string) => {
    if (url === '/approval/pending') {
      return Promise.resolve({ data: { data: opts.pending ?? [] } })
    }
    if (url === '/approval/my-requests') {
      return Promise.resolve({ data: { data: opts.mine ?? [] } })
    }
    if (url === '/sales/collections') {
      return Promise.resolve({
        data: {
          success: true,
          data: { items: [], summary: { overdue: { count: 0, amount: 0 }, today: { count: 0, amount: 0 }, soon: { count: 0, amount: 0 } } },
        },
      })
    }
    return Promise.resolve({ data: { data: [] } })
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  mockRole = 'ADMIN'
})

describe('Header approval notifications', () => {
  it('shows combined badge for USER role, renders pending & decided sections, and renders non-clickable divs', async () => {
    mockRole = 'USER'
    const nowIso = new Date().toISOString()
    const pending: ApprovalRequest[] = [
      makeReq({ id: 'p1', request_number: 'APR-P-001', status: 'PENDING', description: 'ขออนุมัติใบสั่งซื้อ', amount: 15000 }),
      makeReq({ id: 'p2', request_number: 'APR-P-002', status: 'PENDING', description: 'ขอปรับสต็อก', amount: 0 }),
    ]
    const mine: ApprovalRequest[] = [
      makeReq({
        id: 'm1',
        request_number: 'APR-M-001',
        status: 'APPROVED',
        description: 'คำขอเบิกเงินสด',
        amount: 2500,
        updated_at: nowIso,
      }),
    ]
    setupApiMock({ pending, mine })

    render(
      <MemoryRouter>
        <Header onMenuClick={vi.fn()} />
      </MemoryRouter>
    )

    const badge = await screen.findByTestId('bell-badge')
    expect(badge.textContent).toBe('3')

    fireEvent.click(screen.getByRole('button', { name: 'การแจ้งเตือน' }))

    await waitFor(() => {
      expect(screen.getByText('รอคุณอนุมัติ')).toBeDefined()
      expect(screen.getByText('ผลคำขอของคุณ')).toBeDefined()
      expect(screen.getByText('APR-P-001')).toBeDefined()
      expect(screen.getByText('ขออนุมัติใบสั่งซื้อ')).toBeDefined()
      expect(screen.getByText('฿15,000')).toBeDefined()
      expect(screen.getByText('APR-P-002')).toBeDefined()
      expect(screen.getByText('APR-M-001')).toBeDefined()
      expect(screen.getByText('คำขอเบิกเงินสด')).toBeDefined()
      expect(screen.getByText('฿2,500')).toBeDefined()
      expect(screen.getByText('อนุมัติแล้ว')).toBeDefined()
    })

    expect(screen.getByText('APR-P-001').closest('button')).toBeNull()
    expect(screen.getByText('APR-M-001').closest('button')).toBeNull()
  })

  it('navigates ADMIN to /approvals on pending click and to /approvals tab mine on decided click', async () => {
    mockRole = 'ADMIN'
    const nowIso = new Date().toISOString()
    setupApiMock({
      pending: [makeReq({ id: 'p1', request_number: 'APR-PEND-1', status: 'PENDING', description: 'รออนุมัติ' })],
      mine: [makeReq({ id: 'm1', request_number: 'APR-DEC-1', status: 'REJECTED', description: 'ไม่อนุมัติแล้ว', updated_at: nowIso })],
    })

    render(
      <MemoryRouter>
        <Header onMenuClick={vi.fn()} />
      </MemoryRouter>
    )

    await screen.findByTestId('bell-badge')
    fireEvent.click(screen.getByRole('button', { name: 'การแจ้งเตือน' }))

    await waitFor(() => {
      expect(screen.getByText('APR-DEC-1')).toBeDefined()
      expect(screen.getByText('ไม่อนุมัติ')).toBeDefined()
    })

    fireEvent.click(screen.getByText('APR-DEC-1'))
    expect(mockNavigate).toHaveBeenCalledWith('/approvals', { state: { tab: 'mine' } })

    fireEvent.click(screen.getByRole('button', { name: 'การแจ้งเตือน' }))
    await waitFor(() => expect(screen.getByText('APR-PEND-1')).toBeDefined())

    fireEvent.click(screen.getByText('APR-PEND-1'))
    expect(mockNavigate).toHaveBeenCalledWith('/approvals')
  })

  it('opens ApprovalInbox on "คำขอของฉัน" tab when location.state.tab is "mine"', async () => {
    setupApiMock({
      pending: [makeReq({ id: 'p1', request_number: 'REQ-PEND-99', status: 'PENDING', description: 'รออยู่' })],
      mine: [makeReq({ id: 'm1', request_number: 'REQ-MINE-99', status: 'APPROVED', description: 'ของฉัน' })],
    })

    render(
      <MemoryRouter initialEntries={[{ pathname: '/approvals', state: { tab: 'mine' } }]}>
        <ApprovalInbox />
      </MemoryRouter>
    )

    const mineTab = screen.getByRole('button', { name: /คำขอของฉัน/ })
    expect(mineTab.className).toContain('border-[var(--primary)]')

    await waitFor(() => {
      expect(screen.getByText('REQ-MINE-99')).toBeDefined()
    })
    expect(screen.queryByText('REQ-PEND-99')).toBeNull()
  })

  it('records seen timestamp in localStorage on bell open and drops unseen-decided from badge while keeping pending count', async () => {
    mockRole = 'USER'
    const recentIso = new Date(Date.now() - 60_000).toISOString()
    setupApiMock({
      pending: [
        makeReq({ id: 'p1', request_number: 'APR-P1', status: 'PENDING' }),
        makeReq({ id: 'p2', request_number: 'APR-P2', status: 'PENDING' }),
      ],
      mine: [
        makeReq({ id: 'm1', request_number: 'APR-M1', status: 'APPROVED', updated_at: recentIso }),
      ],
    })

    render(
      <MemoryRouter>
        <Header onMenuClick={vi.fn()} />
      </MemoryRouter>
    )

    const badge = await screen.findByTestId('bell-badge')
    expect(badge.textContent).toBe('3')

    fireEvent.click(screen.getByRole('button', { name: 'การแจ้งเตือน' }))

    const stored = localStorage.getItem('bell-seen-approvals-u1')
    expect(stored).toBeTruthy()
    expect(Number.isNaN(Date.parse(stored!))).toBe(false)

    await waitFor(() => {
      expect(screen.getByTestId('bell-badge').textContent).toBe('2')
    })
  })

  it('excludes AUTO, PENDING, and >7d decided items while including recent EXECUTED using approver_2_at fallback', async () => {
    mockRole = 'USER'
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const oldIso = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()

    setupApiMock({
      pending: [],
      mine: [
        makeReq({ id: 'm-auto', request_number: 'APR-AUTO', status: 'AUTO', updated_at: recentIso }),
        makeReq({ id: 'm-pend', request_number: 'APR-STILL-PEND', status: 'PENDING', updated_at: recentIso }),
        makeReq({ id: 'm-old', request_number: 'APR-OLD-DEC', status: 'APPROVED', updated_at: oldIso }),
        makeReq({
          id: 'm-exec',
          request_number: 'APR-EXEC-FALLBACK',
          status: 'EXECUTED',
          description: 'ดำเนินการแล้ว',
          approver_2_at: recentIso,
        }),
      ],
    })

    render(
      <MemoryRouter>
        <Header onMenuClick={vi.fn()} />
      </MemoryRouter>
    )

    const badge = await screen.findByTestId('bell-badge')
    expect(badge.textContent).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'การแจ้งเตือน' }))

    await waitFor(() => {
      expect(screen.getByText('APR-EXEC-FALLBACK')).toBeDefined()
    })
    expect(screen.queryByText('APR-AUTO')).toBeNull()
    expect(screen.queryByText('APR-STILL-PEND')).toBeNull()
    expect(screen.queryByText('APR-OLD-DEC')).toBeNull()
  })
})
