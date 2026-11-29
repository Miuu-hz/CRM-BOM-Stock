import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Bell,
  Box,
  ClipboardList,
  FileCheck,
  FileText,
  Layers,
  Loader2,
  Menu,
  Moon,
  Package,
  Receipt,
  Search,
  Settings,
  ShoppingCart,
  Star,
  Store,
  Sun,
  Truck,
  User,
  Users,
  Wrench,
  X,
} from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import searchService from '../../services/search'
import api from '../../services/api'
import { canManageCollections, type CollectionItem, type CollectionsResponse } from '../../services/sales.service'
import approvalService, { decidedBy, type ApprovalRequest, type ApprovalStatus } from '../../services/approval.service'
import { canViewMenu } from '../../config/menuPermissions'
import { useAuth } from '../../contexts/AuthContext'
import { useTheme } from '../../contexts/ThemeContext'
import { useLanguage } from '../../contexts/LanguageContext'
import { SourceDocModal } from '../accounting/SourceDocModal'

const DECIDED_STATUSES = new Set<ApprovalStatus>(['APPROVED', 'EXECUTED', 'REJECTED'])
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

function decisionTimeMs(req: ApprovalRequest): number {
  return Date.parse(req.updated_at || decidedBy(req).at || '') || 0
}

function readSeenAt(key: string | null): string | null {
  if (!key) return null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const SEARCH_ROUTE: Record<string, string> = {
  customer: '/crm', order: '/crm', supplier: '/crm',
  product: '/bom', bom: '/bom', material: '/bom',
  stock: '/stock',
  purchase_order: '/purchase', work_order: '/work-orders',
  sales_order: '/sales', quotation: '/sales', invoice: '/sales',
}

const DOC_ROUTE: Record<string, string> = {
  PURCHASE_REQUEST: '/purchase', GOODS_RECEIPT: '/purchase',
  PURCHASE_INVOICE: '/purchase', SUPPLIER_PAYMENT: '/purchase',
  CREDIT_NOTE: '/sales', PAYMENT: '/sales',
}

interface HeaderProps {
  onMenuClick: () => void
}

function Header({ onMenuClick }: HeaderProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user, isMaster } = useAuth()
  const { theme, toggleTheme } = useTheme()
  const { language, toggleLanguage } = useLanguage()
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<any>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [showResults, setShowResults] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [showNotifications, setShowNotifications] = useState(false)
  const [collections, setCollections] = useState<CollectionItem[]>([])
  const [collectionBadge, setCollectionBadge] = useState(0)
  const [collectionsLoading, setCollectionsLoading] = useState(false)
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([])
  const [myRequests, setMyRequests] = useState<ApprovalRequest[]>([])
  const seenStorageKey = user?.id ? `bell-seen-approvals-${user.id}` : null
  const [approvalsSeenAt, setApprovalsSeenAt] = useState<string | null>(() => readSeenAt(seenStorageKey))
  const [sourceDocModal, setSourceDocModal] = useState<{ kind: string; refId: string; title: string } | null>(null)
  const searchRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const notifRef = useRef<HTMLDivElement>(null)
  const canSeeCollections = canManageCollections(user?.role)

  useEffect(() => {
    setApprovalsSeenAt(readSeenAt(seenStorageKey))
  }, [seenStorageKey])

  const fetchApprovals = useCallback(async () => {
    if (!user?.id) {
      setPendingApprovals([])
      setMyRequests([])
      return
    }
    try {
      const [pending, mine] = await Promise.all([
        approvalService.getPending(),
        approvalService.getMyRequests(),
      ])
      setPendingApprovals(pending)
      setMyRequests(mine)
    } catch {
      setPendingApprovals([])
      setMyRequests([])
    }
  }, [user?.id])

  useEffect(() => {
    fetchApprovals()
    const timer = setInterval(fetchApprovals, 60_000)
    return () => clearInterval(timer)
  }, [fetchApprovals])

  const fetchCollections = useCallback(async () => {
    if (!canSeeCollections) return
    setCollectionsLoading(true)
    try {
      const res = await api.get('/sales/collections')
      const payload = (res.data?.data ?? res.data ?? {}) as Partial<CollectionsResponse>
      const items = Array.isArray(payload.items) ? payload.items : []
      const countOf = (b: unknown) =>
        typeof b === 'number' ? b : (b && typeof (b as any).count === 'number' ? (b as any).count : 0)
      setCollections(items)
      setCollectionBadge(countOf(payload.summary?.overdue) + countOf(payload.summary?.today))
    } catch {
      // โหลดไม่สำเร็จให้แสดงสถานะว่างแบบเงียบ
      setCollections([])
      setCollectionBadge(0)
    } finally {
      setCollectionsLoading(false)
    }
  }, [canSeeCollections])

  // โหลดรายการติดตามบิลตอนเปิดหน้าและรีเฟรชไม่ถี่กว่า 5 นาที
  useEffect(() => {
    if (!canSeeCollections) {
      setCollections([])
      setCollectionBadge(0)
      return
    }
    fetchCollections()
    const timer = setInterval(fetchCollections, 5 * 60 * 1000)
    return () => clearInterval(timer)
  }, [canSeeCollections, fetchCollections])

  // Debounce search
  useEffect(() => {
    const timer = setTimeout(async () => {
      if (searchQuery.trim().length >= 2) {
        setIsSearching(true)
        try {
          const results = await searchService.search(searchQuery)
          setSearchResults(results)
          setActiveIndex(-1)
          setSearchError(null)
          setShowResults(true)
        } catch (error) {
          console.error('Search error:', error)
          setSearchError(t('header.searchError'))
          setSearchResults(null)
          setShowResults(true)
        } finally {
          setIsSearching(false)
        }
      } else {
        setSearchResults(null)
        setShowResults(false)
      }
    }, 300)

    return () => clearTimeout(timer)
  }, [searchQuery, t])

  // Close on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(event.target as Node)) {
        setShowResults(false)
      }
      if (notifRef.current && !notifRef.current.contains(event.target as Node)) {
        setShowNotifications(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Handle keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Ctrl+K or Cmd+K to focus search
      if ((event.ctrlKey || event.metaKey) && event.key === 'k') {
        event.preventDefault()
        inputRef.current?.focus()
      }
      // Escape to close results
      if (event.key === 'Escape') {
        setShowResults(false)
        setShowNotifications(false)
        inputRef.current?.blur()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  const handleResultClick = useCallback(
    (item: any) => {
      setShowResults(false)
      setSearchQuery('')
      setActiveIndex(-1)

      if (item.type === 'document') {
        const docPath = DOC_ROUTE[item.docKind]
        const openId = item.docKind === 'PAYMENT' ? item.invoiceId : item.id
        if (docPath && openId) {
          navigate(docPath, { state: { openType: item.docKind, openId, openItem: item } })
          return
        }
        setSourceDocModal({ kind: item.docKind, refId: item.id, title: item.label })
        return
      }
      // หน้าปลายทางรับ state นี้ผ่าน useOpenFromSearch แล้วเปิดรายการนั้นให้เลย
      const path = SEARCH_ROUTE[item.type]
      if (path) navigate(path, { state: { openType: item.type, openId: item.type === 'order' ? item.customer_id : item.id, openItem: item } })
    },
    [navigate]
  )

  const clearSearch = () => {
    setSearchQuery('')
    setSearchResults(null)
    setSearchError(null)
    setShowResults(false)
    inputRef.current?.focus()
  }

  const hasResults =
    searchResults &&
    ((searchResults.customers || []).length > 0 ||
      (searchResults.orders || []).length > 0 ||
      (searchResults.products || []).length > 0 ||
      (searchResults.materials || []).length > 0 ||
      (searchResults.boms || []).length > 0 ||
      (searchResults.stock || []).length > 0 ||
      (searchResults.suppliers || []).length > 0 ||
      (searchResults.purchase_orders || []).length > 0 ||
      (searchResults.work_orders || []).length > 0 ||
      (searchResults.sales_orders || []).length > 0 ||
      (searchResults.quotations || []).length > 0 ||
      (searchResults.invoices || []).length > 0 ||
      (searchResults.documents || []).length > 0)

  const totalResults = searchResults
    ? (searchResults.customers || []).length +
      (searchResults.orders || []).length +
      (searchResults.products || []).length +
      (searchResults.materials || []).length +
      (searchResults.boms || []).length +
      (searchResults.stock || []).length +
      (searchResults.suppliers || []).length +
      (searchResults.purchase_orders || []).length +
      (searchResults.work_orders || []).length +
      (searchResults.sales_orders || []).length +
      (searchResults.quotations || []).length +
      (searchResults.invoices || []).length +
      (searchResults.documents || []).length
    : 0

  const sectionConfig = [
    { key: 'customers', items: searchResults?.customers, icon: Users, color: 'text-[var(--primary)]' },
    { key: 'orders', items: searchResults?.orders, icon: ShoppingCart, color: 'text-success' },
    { key: 'products', items: searchResults?.products, icon: Package, color: 'text-phopy-mango' },
    { key: 'materials', items: searchResults?.materials, icon: Layers, color: 'text-warning' },
    { key: 'billOfMaterials', items: searchResults?.boms, icon: Box, color: 'text-info' },
    { key: 'stockItems', items: searchResults?.stock, icon: Package, color: 'text-phopy-mango' },
    { key: 'suppliers', items: searchResults?.suppliers, icon: Truck, color: 'text-[var(--primary)]' },
    { key: 'purchaseOrders', items: searchResults?.purchase_orders, icon: ClipboardList, color: 'text-warning' },
    { key: 'workOrders', items: searchResults?.work_orders, icon: Wrench, color: 'text-[var(--primary)]' },
    { key: 'salesOrders', items: searchResults?.sales_orders, icon: FileCheck, color: 'text-success' },
    { key: 'quotations', items: searchResults?.quotations, icon: FileText, color: 'text-[var(--primary)]' },
    { key: 'invoices', items: searchResults?.invoices, icon: Receipt, color: 'text-danger' },
    { key: 'documents', items: searchResults?.documents, icon: FileText, color: 'text-[var(--primary)]' },
  ]
  const flatItems = sectionConfig.flatMap(s => s.items || [])

  const cutoffMs = Date.now() - SEVEN_DAYS_MS
  const pendingShown = [...pendingApprovals]
    .sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0))
    .slice(0, 10)
  const recentDecided = myRequests
    .filter(r => DECIDED_STATUSES.has(r.status) && decisionTimeMs(r) >= cutoffMs)
    .sort((a, b) => decisionTimeMs(b) - decisionTimeMs(a))
  const decidedShown = recentDecided.slice(0, 10)
  const lastSeenMs = approvalsSeenAt ? (Date.parse(approvalsSeenAt) || 0) : 0
  const unseenDecidedCount = recentDecided.filter(r => decisionTimeMs(r) > lastSeenMs).length
  const totalBadge = (canSeeCollections ? collectionBadge : 0) + pendingApprovals.length + unseenDecidedCount
  const canOpenApprovals = canViewMenu(user?.role, '/approvals', user?.departments)

  return (
    <>
    <header className="phopy-header px-2 sm:px-6 py-3 sticky top-0 z-40 h-16 transition-colors">
      <div className="flex items-center justify-between h-full">
        {/* Left Section */}
        <div className="flex items-center gap-1 sm:gap-4">
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={onMenuClick}
            className="p-2.5 rounded-full hover:bg-[var(--surface-2)] transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
            aria-label={t('header.openMenu')}
          >
            <Menu className="w-6 h-6 text-[var(--fg-2)]" />
          </motion.button>

          {/* Search Bar */}
          <div ref={searchRef} className="relative hidden lg:block" role="search">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--fg-4)] pointer-events-none" aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              placeholder={t('header.searchPlaceholder')}
              aria-label={t('header.searchLabel')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onFocus={() => searchQuery.length >= 2 && setShowResults(true)}
              onKeyDown={(e) => {
                if (!flatItems.length) return
                if (e.key === 'ArrowDown') { e.preventDefault(); setShowResults(true); setActiveIndex(i => (i + 1) % flatItems.length) }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setShowResults(true); setActiveIndex(i => (i <= 0 ? flatItems.length - 1 : i - 1)) }
                else if (e.key === 'Enter' && showResults) { e.preventDefault(); handleResultClick(flatItems[activeIndex >= 0 ? activeIndex : 0]) }
              }}
              className="w-64 xl:w-96 h-10 pl-10 pr-10 text-sm rounded-full bg-[var(--surface-2)]/60 hover:bg-[var(--surface)]/90 focus:bg-[var(--surface)] border border-[var(--border)]/60 hover:border-phopy-indigo/40 focus:border-phopy-indigo text-[var(--fg-1)] placeholder-[var(--fg-4)] transition-all duration-200 focus:outline-none focus:ring-4 focus:ring-phopy-indigo/15 shadow-sm"
            />
            {isSearching ? (
              <Loader2 className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--primary)] animate-spin" aria-hidden="true" />
            ) : searchQuery ? (
              <button
                onClick={clearSearch}
                className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 hover:bg-[var(--surface-2)] rounded-full cursor-pointer"
                aria-label={t('header.clearSearch')}
              >
                <X className="w-4 h-4 text-[var(--fg-3)] hover:text-[var(--fg-2)]" />
              </button>
            ) : null}

            {/* Search Results Dropdown */}
            <AnimatePresence>
              {showResults && (
                <motion.div
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="absolute top-full mt-2 left-0 right-0 w-[500px] max-h-[70vh] overflow-y-auto bg-[var(--surface)] border border-[var(--border)] rounded-lg shadow-3"
                >
                  {searchError && !isSearching && (
                    <div className="p-6 text-center text-danger">
                      <p>{searchError}</p>
                    </div>
                  )}

                  {!searchError && !hasResults && !isSearching && searchQuery.length >= 2 && (
                    <div className="p-6 text-center text-[var(--fg-3)]">
                      <Search className="w-10 h-10 mx-auto mb-3 opacity-50" />
                      <p>{t('header.noResultsFor', { query: searchQuery })}</p>
                      <p className="text-sm mt-1">{t('header.tryDifferentKeyword')}</p>
                    </div>
                  )}

                  {hasResults && (
                    <div className="p-2">
                      <p className="px-3 py-2 text-xs text-[var(--fg-4)] uppercase tracking-wider">
                        {t('header.foundResults', { count: totalResults })}
                      </p>

                      {sectionConfig.map(({ key, items, icon, color }) =>
                        items && items.length > 0 ? (
                          <ResultSection
                            key={key}
                            title={key === 'documents' ? 'เอกสาร' : t(`header.${key}`)}
                            icon={icon}
                            items={items}
                            activeItem={flatItems[activeIndex]}
                            onItemClick={handleResultClick}
                            color={color}
                          />
                        ) : null
                      )}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Right Section */}
        <div className="flex items-center gap-0.5 sm:gap-2">

          {/* Notifications */}
          <div ref={notifRef} className="relative">
            <motion.button
              whileHover={{ scale: 1.05 }}
              whileTap={{ scale: 0.95 }}
              onClick={() => {
                const next = !showNotifications
                setShowNotifications(next)
                if (next) {
                  const nowIso = new Date().toISOString()
                  setApprovalsSeenAt(nowIso)
                  if (seenStorageKey) {
                    try {
                      localStorage.setItem(seenStorageKey, nowIso)
                    } catch {
                      // ignore storage errors
                    }
                  }
                  fetchApprovals()
                  if (canSeeCollections) fetchCollections()
                }
              }}
              className="relative p-2.5 rounded-full hover:bg-[var(--surface-2)] transition-colors group min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
              aria-label={t('header.notifications')}
              aria-expanded={showNotifications}
            >
              <Bell className="w-5 h-5 text-[var(--fg-3)] group-hover:text-[var(--primary)] transition-colors" />
              {totalBadge > 0 && (
                <span
                  data-testid="bell-badge"
                  className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-danger text-white text-[10px] font-bold flex items-center justify-center leading-none"
                >
                  {totalBadge > 99 ? '99+' : totalBadge}
                </span>
              )}
            </motion.button>
            <AnimatePresence>
              {showNotifications && (() => {
                const dueItems = canSeeCollections
                  ? collections.filter(it => it.days_left !== null && it.days_left <= 3)
                    .sort((a, b) => Math.abs(a.days_left as number) - Math.abs(b.days_left as number)).slice(0, 20)
                  : []
                const hasAnyItems = pendingShown.length > 0 || decidedShown.length > 0 || dueItems.length > 0
                const totalCount = pendingApprovals.length + recentDecided.length + dueItems.length
                return (
                  <motion.div
                    initial={{ opacity: 0, y: -8, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -8, scale: 0.97 }}
                    transition={{ duration: 0.15 }}
                    className="absolute right-0 top-full mt-2 w-80 sm:w-96 max-w-[calc(100vw-2rem)] bg-[var(--surface)] border border-[var(--border)] rounded-xl shadow-3 z-50 overflow-hidden"
                  >
                    <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between">
                      <span className="text-sm font-semibold text-[var(--fg-1)]">
                        {t('header.notifications')}
                      </span>
                      <span className="text-xs text-[var(--fg-4)]">
                        {hasAnyItems ? t('header.collectionsCount', { count: totalCount }) : t('header.allNotifications')}
                      </span>
                    </div>
                    {collectionsLoading && !hasAnyItems ? (
                      <div className="py-10 flex flex-col items-center justify-center gap-2">
                        <Loader2 className="w-6 h-6 text-[var(--primary)] animate-spin" />
                      </div>
                    ) : !hasAnyItems ? (
                      <div className="py-10 flex flex-col items-center justify-center gap-2">
                        <Bell className="w-8 h-8 text-[var(--fg-4)]" />
                        <p className="text-sm text-[var(--fg-3)]">{t('header.noNotifications')}</p>
                      </div>
                    ) : (
                      <div className="max-h-[65vh] overflow-y-auto">
                        {pendingShown.length > 0 && (
                          <div>
                            <div className="px-4 py-2 bg-[var(--surface-2)]/60 border-b border-[var(--border)]/60 flex items-center justify-between">
                              <span className="text-xs font-semibold text-[var(--fg-2)]">
                                {t('header.approvalsPendingTitle')}
                              </span>
                              <span className="text-xs text-[var(--fg-4)]">{pendingApprovals.length}</span>
                            </div>
                            <div className="divide-y divide-[var(--border)]/60">
                              {pendingShown.map((req) => {
                                const rowBody = (
                                  <>
                                    <div className="min-w-0 flex-1">
                                      <p className="font-mono text-xs font-semibold text-[var(--primary)] truncate">{req.request_number}</p>
                                      <p className="text-sm text-[var(--fg-1)] truncate">{req.description || req.module_type}</p>
                                    </div>
                                    {Number(req.amount) > 0 && (
                                      <div className="text-right shrink-0">
                                        <p className="text-sm font-semibold text-[var(--fg-1)] tabular-nums">
                                          ฿{Number(req.amount).toLocaleString('th-TH', { maximumFractionDigits: 2 })}
                                        </p>
                                      </div>
                                    )}
                                  </>
                                )
                                return canOpenApprovals ? (
                                  <button
                                    key={req.id}
                                    type="button"
                                    onClick={() => {
                                      setShowNotifications(false)
                                      navigate('/approvals')
                                    }}
                                    className="w-full text-left px-4 py-3 hover:bg-[var(--surface-2)] transition-colors flex items-start justify-between gap-3 cursor-pointer"
                                  >
                                    {rowBody}
                                  </button>
                                ) : (
                                  <div
                                    key={req.id}
                                    className="w-full text-left px-4 py-3 flex items-start justify-between gap-3"
                                  >
                                    {rowBody}
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )}

                        {decidedShown.length > 0 && (
                          <div>
                            <div className="px-4 py-2 bg-[var(--surface-2)]/60 border-b border-[var(--border)]/60 flex items-center justify-between">
                              <span className="text-xs font-semibold text-[var(--fg-2)]">
                                {t('header.approvalsDecidedTitle')}
                              </span>
                              <span className="text-xs text-[var(--fg-4)]">{recentDecided.length}</span>
                            </div>
                            <div className="divide-y divide-[var(--border)]/60">
                              {decidedShown.map((req) => {
                                const isRejected = req.status === 'REJECTED'
                                const rowBody = (
                                  <>
                                    <div className="min-w-0 flex-1">
                                      <p className="font-mono text-xs font-semibold text-[var(--primary)] truncate">{req.request_number}</p>
                                      <p className="text-sm text-[var(--fg-1)] truncate">{req.description || req.module_type}</p>
                                    </div>
                                    <div className="text-right shrink-0 space-y-1">
                                      {Number(req.amount) > 0 && (
                                        <p className="text-sm font-semibold text-[var(--fg-1)] tabular-nums">
                                          ฿{Number(req.amount).toLocaleString('th-TH', { maximumFractionDigits: 2 })}
                                        </p>
                                      )}
                                      <span
                                        className={`inline-block text-[11px] font-medium px-2 py-0.5 rounded-full ${
                                          isRejected ? 'text-danger bg-[var(--danger-soft)]' : 'text-success bg-[var(--success-soft)]'
                                        }`}
                                      >
                                        {isRejected ? t('header.approvalRejected') : t('header.approvalApproved')}
                                      </span>
                                    </div>
                                  </>
                                )
                                return canOpenApprovals ? (
                                  <button
                                    key={req.id}
                                    type="button"
                                    onClick={() => {
                                      setShowNotifications(false)
                                      navigate('/approvals', { state: { tab: 'mine' } })
                                    }}
                                    className="w-full text-left px-4 py-3 hover:bg-[var(--surface-2)] transition-colors flex items-start justify-between gap-3 cursor-pointer"
                                  >
                                    {rowBody}
                                  </button>
                                ) : (
                                  <div
                                    key={req.id}
                                    className="w-full text-left px-4 py-3 flex items-start justify-between gap-3"
                                  >
                                    {rowBody}
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )}

                        {canSeeCollections && dueItems.length > 0 && (
                          <div>
                            <div className="px-4 py-2 bg-[var(--surface-2)]/60 border-b border-[var(--border)]/60 flex items-center justify-between">
                              <span className="text-xs font-semibold text-[var(--fg-2)]">
                                {t('header.collectionsTitle')}
                              </span>
                              <span className="text-xs text-[var(--fg-4)]">{dueItems.length}</span>
                            </div>
                            <div className="divide-y divide-[var(--border)]/60">
                              {dueItems.map((item) => {
                                const d = item.days_left as number
                                const daysText = d < 0
                                  ? t('header.collectionsOverdue', { days: Math.abs(d) })
                                  : d === 0
                                    ? t('header.collectionsDueToday')
                                    : t('header.collectionsDueSoon', { days: d })
                                const daysTone = d < 0
                                  ? 'text-danger bg-[var(--danger-soft)]'
                                  : d === 0
                                    ? 'text-danger bg-[var(--danger-soft)]'
                                    : 'text-warning bg-[var(--warning-soft)]'
                                return (
                                  <button
                                    key={`${item.kind}-${item.id}`}
                                    type="button"
                                    onClick={() => {
                                      setShowNotifications(false)
                                      navigate(`/crm?customer=${encodeURIComponent(item.customer_id)}&tab=collections`)
                                    }}
                                    className="w-full text-left px-4 py-3 hover:bg-[var(--surface-2)] transition-colors flex items-start justify-between gap-3 cursor-pointer"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <p className="font-mono text-xs font-semibold text-[var(--primary)] truncate">{item.number}</p>
                                      <p className="text-sm text-[var(--fg-1)] truncate">{item.customer_name}</p>
                                    </div>
                                    <div className="text-right shrink-0 space-y-1">
                                      <p className="text-sm font-semibold text-[var(--fg-1)] tabular-nums">
                                        ฿{Number(item.amount || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 })}
                                      </p>
                                      <span className={`inline-block text-[11px] font-medium px-2 py-0.5 rounded-full ${daysTone}`}>
                                        {daysText}
                                      </span>
                                    </div>
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </motion.div>
                )
              })()}
            </AnimatePresence>
          </div>

          {/* Cashier - Quick Access */}
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => navigate('/cashier')}
            className="relative p-2.5 rounded-full hover:bg-[var(--surface-2)] transition-colors group min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
            aria-label={t('header.cashier')}
          >
            <Store className="w-5 h-5 text-[var(--fg-3)] group-hover:text-[var(--primary)] transition-colors" />
          </motion.button>

          {/* Theme Toggle */}
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={toggleTheme}
            className="p-2.5 rounded-full hover:bg-[var(--surface-2)] transition-colors group min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
            aria-label={theme === 'light' ? t('header.darkTheme') : t('header.lightTheme')}
          >
            {theme === 'light' ? (
              <Moon className="w-5 h-5 text-[var(--fg-3)] group-hover:text-[var(--primary)] transition-colors" />
            ) : (
              <Sun className="w-5 h-5 text-[var(--fg-3)] group-hover:text-phopy-mango transition-colors" />
            )}
          </motion.button>

          {/* Language Toggle */}
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={toggleLanguage}
            className="px-2.5 py-1.5 rounded-full hover:bg-[var(--surface-2)] transition-colors group min-h-[40px] flex items-center justify-center cursor-pointer text-sm font-semibold text-[var(--fg-3)] group-hover:text-[var(--primary)]"
            aria-label={language === 'th' ? 'Switch to English' : 'Switch to Thai'}
          >
            {language === 'th' ? 'TH' : 'EN'}
          </motion.button>

          {/* Settings */}
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => navigate('/settings')}
            className="p-2.5 rounded-full hover:bg-[var(--surface-2)] transition-colors group min-h-[40px] min-w-[40px] hidden sm:flex items-center justify-center cursor-pointer"
            aria-label={t('header.settings')}
          >
            <Settings className="w-5 h-5 text-[var(--fg-3)] group-hover:text-[var(--primary)] transition-colors" />
          </motion.button>

          {/* User Profile */}
          <motion.div
            whileHover={{ scale: 1.02 }}
            className="phopy-profile-pill flex items-center gap-3 p-1 lg:pl-2.5 lg:pr-4 lg:py-1.5 rounded-full transition-all cursor-pointer shadow-sm" 
            onClick={() => navigate('/settings')}
          >
            <div className={`w-9 h-9 rounded-full flex items-center justify-center ${
              isMaster
                ? 'bg-gradient-to-br from-phopy-mango to-phopy-mango-600'
                : 'bg-gradient-to-br from-phopy-indigo to-phopy-indigo-700'
            }`}>
              <User className="w-5 h-5 text-white" />
            </div>
            <div className="hidden lg:block">
              <p className="text-sm font-semibold text-[var(--fg-1)]">{user?.name || 'User'}</p>
              <p className={`text-xs font-medium ${isMaster ? 'text-phopy-mango' : 'text-[var(--fg-3)]'}`}>
                {isMaster ? <><Star className="w-3 h-3 fill-current" /> MASTER</> : (user?.role || 'USER')}
              </p>
            </div>
          </motion.div>
        </div>
      </div>
    </header>
    <AnimatePresence>
      {sourceDocModal && (
        <SourceDocModal
          kind={sourceDocModal.kind}
          refId={sourceDocModal.refId}
          title={sourceDocModal.title}
          onClose={() => setSourceDocModal(null)}
        />
      )}
    </AnimatePresence>
    </>
  )
}

// Result Section Component
function ResultSection({
  title,
  icon: Icon,
  items,
  activeItem,
  onItemClick,
  color,
}: {
  title: string
  icon: any
  items: any[]
  activeItem?: any
  onItemClick: (item: any) => void
  color: string
}) {
  return (
    <div className="mb-2">
      <div className={`flex items-center gap-2 px-3 py-2 ${color}`}>
        <Icon className="w-4 h-4" />
        <span className="text-sm font-medium">{title}</span>
        <span className="text-xs bg-[var(--surface-2)] text-[var(--fg-3)] px-2 py-0.5 rounded-full">
          {items.length}
        </span>
      </div>
      <div className="space-y-1">
        {(items || []).map((item) => {
          const isActive = activeItem === item
          return (
            <motion.button
              key={`${item.type}-${item.docKind || ''}-${item.id}`}
              ref={(el) => { if (isActive && el) el.scrollIntoView({ block: 'nearest' }) }}
              whileHover={{ x: 4 }}
              onClick={() => onItemClick(item)}
              className={`w-full text-left px-4 py-2 rounded-lg transition-colors group ${
                isActive ? 'bg-[var(--primary-soft)] ring-1 ring-[var(--primary)]/40' : 'hover:bg-[var(--primary-soft)]'
              }`}
            >
              <p className={`transition-colors text-sm ${isActive ? 'text-[var(--primary)] font-medium' : 'text-[var(--fg-1)] group-hover:text-[var(--primary)]'}`}>
                {item.label}
              </p>
              <p className="text-xs text-[var(--fg-4)]">{item.subtitle}</p>
            </motion.button>
          )
        })}
      </div>
    </div>
  )
}

export default Header
