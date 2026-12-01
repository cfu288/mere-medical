import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { format, parseISO } from 'date-fns';
import { useDebounceCallback } from '@react-hook/debounce';
import { BundleEntry, FhirResource } from 'fhir/r2';
import { RxDatabase } from 'rxdb';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import { useUser } from '../../../app/providers/UserProvider';
import { DatabaseCollections } from '../../../app/providers/DatabaseCollections';
import { ClinicalDocument } from '../../../models/clinical-document/ClinicalDocument.type';
import { QueryStatus, RecordsByDate } from '../types';
import { fetchRecords, PAGE_SIZE } from '../TimelineTab';
import { findTimelineDocuments } from '../../../repositories/ClinicalDocumentRepository';
import {
  NO_FILTERS,
  TimelineFilters,
  toTimelineQuery,
} from '../timelineFilters';

export const GROUPED_VIEW_BATCH_SIZE = 250;

export async function fetchRawRecords(
  db: RxDatabase<DatabaseCollections>,
  user_id: string,
  offset: number,
  limit: number,
  filters: TimelineFilters = NO_FILTERS,
): Promise<ClinicalDocument<BundleEntry<FhirResource>>[]> {
  return findTimelineDocuments<BundleEntry<FhirResource>>(db, user_id, {
    skip: offset,
    limit,
    ...toTimelineQuery(filters),
  });
}

export function getRecordDateKey(
  record: ClinicalDocument<BundleEntry<FhirResource>>,
): string {
  const date = parseISO(record.metadata?.date || '');
  // one bad date would stop the whole timeline from loading
  if (Number.isNaN(date.getTime())) {
    return new Date(0).toISOString().split('T')[0];
  }
  return format(date, 'yyyy-MM-dd');
}

// the database can return dates out of order, so the timeline sorts them itself
function newestDateFirst(
  grouped: Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]>,
): Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]> {
  return Object.fromEntries(
    Object.entries(grouped).sort(([a], [b]) => b.localeCompare(a)),
  );
}

export function groupRecordsByDate(
  records: ClinicalDocument<BundleEntry<FhirResource>>[],
): Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]> {
  const grouped: Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]> =
    {};

  for (const record of records) {
    const dateKey = getRecordDateKey(record);
    if (grouped[dateKey]) {
      grouped[dateKey].push(record);
    } else {
      grouped[dateKey] = [record];
    }
  }

  return newestDateFirst(grouped);
}

export function mergeRecordsByDate(
  existing:
    | Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]>
    | undefined,
  incoming: Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]>,
): Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]> {
  if (!existing) return incoming;
  const merged = { ...existing };
  for (const [dateKey, records] of Object.entries(incoming)) {
    merged[dateKey] = merged[dateKey]
      ? [...merged[dateKey], ...records]
      : records;
  }
  return newestDateFirst(merged);
}

/**
 * Returns the records for the given dates. It stops at the first record from
 * another date because the next page has to start there. The records can be out
 * of date order, so skipping over one would mean it never gets loaded. The date
 * of the first record is always included.
 */
function truncateToDates(
  records: ClinicalDocument<BundleEntry<FhirResource>>[],
  datesToKeep: Set<string>,
  existingOffset: number,
  hasMore: boolean,
) {
  const firstDate = getRecordDateKey(records[0]);
  const end = records.findIndex((record) => {
    const dateKey = getRecordDateKey(record);
    return dateKey !== firstDate && !datesToKeep.has(dateKey);
  });
  const kept = end === -1 ? records : records.slice(0, end);
  return {
    records: groupRecordsByDate(kept),
    hasMore: hasMore || kept.length < records.length,
    lastOffset: existingOffset + kept.length,
  };
}

export type PartialResultsCallback = (partial: {
  records: Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]>;
  hasMore: boolean;
  lastOffset: number;
}) => void;

/**
 * Fetches records grouped by date with incremental loading for the timeline view.
 *
 * Uses a timeout with the following behavior:
 * - Normal: Fetches until `minDays` complete days are loaded
 * - Timeout with 1+ complete days: Returns only complete days immediately
 * - Timeout with 0 complete days: Emits partial results each batch until at least
 *   one day is complete, so the user sees progress rather than a loading screen
 *
 * A day is "complete" when we've confirmed no more records exist for that date
 * (by seeing a record from a different date in the sorted results).
 */
export async function fetchRecordsUntilCompleteDays(
  db: RxDatabase<DatabaseCollections>,
  user_id: string,
  minDays = 5,
  existingOffset = 0,
  timeoutMs = 3000,
  onPartialResults?: PartialResultsCallback,
  filters: TimelineFilters = NO_FILTERS,
): Promise<{
  records: Record<string, ClinicalDocument<BundleEntry<FhirResource>>[]>;
  hasMore: boolean;
  lastOffset: number;
}> {
  const startTime = Date.now();
  let offset = existingOffset;
  const allRecords: ClinicalDocument<BundleEntry<FhirResource>>[] = [];
  const uniqueDates = new Set<string>();
  const completeDates = new Set<string>();
  let newestDate: string | null = null;
  let hasMore = true;
  let iteration = 0;

  for (;;) {
    iteration++;
    const batchStartTime = Date.now();
    const batch = await fetchRawRecords(
      db,
      user_id,
      offset,
      GROUPED_VIEW_BATCH_SIZE,
      filters,
    );
    const batchDuration = Date.now() - batchStartTime;
    const elapsed = Date.now() - startTime;

    console.debug('[fetchRecordsUntilCompleteDays] batch fetched', {
      iteration,
      batchSize: batch.length,
      batchDuration,
      elapsed,
      timeoutMs,
      offset,
      uniqueDates: uniqueDates.size,
      completeDates: completeDates.size,
      totalRecords: allRecords.length,
    });

    if (batch.length === 0) {
      console.debug('[fetchRecordsUntilCompleteDays] exiting: empty batch');
      hasMore = false;
      break;
    }

    for (const record of batch) {
      const dateKey = getRecordDateKey(record);
      if (newestDate && dateKey < newestDate) {
        completeDates.add(newestDate);
      }
      newestDate = dateKey;
      uniqueDates.add(dateKey);
    }

    allRecords.push(...batch);
    offset += batch.length;

    if (batch.length < GROUPED_VIEW_BATCH_SIZE) {
      console.debug('[fetchRecordsUntilCompleteDays] exiting: partial batch', {
        batchSize: batch.length,
        expectedSize: GROUPED_VIEW_BATCH_SIZE,
      });
      hasMore = false;
      break;
    }

    const timeoutExceeded = elapsed > timeoutMs;
    const hasEnoughDays = uniqueDates.size >= minDays;

    console.debug('[fetchRecordsUntilCompleteDays] exit check', {
      iteration,
      hasEnoughDays,
      timeoutExceeded,
      uniqueDates: uniqueDates.size,
      completeDates: completeDates.size,
      minDays,
    });

    if (timeoutExceeded && completeDates.size >= 1) {
      console.debug(
        '[fetchRecordsUntilCompleteDays] timeout with complete days, returning early',
        {
          completeDates: completeDates.size,
        },
      );
      return truncateToDates(
        allRecords,
        completeDates,
        existingOffset,
        hasMore,
      );
    }

    if (timeoutExceeded && completeDates.size === 0) {
      console.debug(
        '[fetchRecordsUntilCompleteDays] timeout with 0 complete days, emitting partial',
        {
          uniqueDates: uniqueDates.size,
          totalRecords: allRecords.length,
        },
      );
      if (onPartialResults) {
        onPartialResults({
          records: groupRecordsByDate(allRecords),
          hasMore: true,
          lastOffset: offset,
        });
      }
    }

    if (completeDates.size >= minDays) {
      console.debug(
        '[fetchRecordsUntilCompleteDays] exiting: have enough complete days',
        { completeDates: completeDates.size, minDays },
      );
      break;
    }

    if (hasEnoughDays) {
      const checkBatch = await fetchRawRecords(db, user_id, offset, 1, filters);
      if (checkBatch.length === 0) {
        console.debug(
          '[fetchRecordsUntilCompleteDays] exiting: no more records after exit check',
        );
        hasMore = false;
        break;
      }

      const nextDate = getRecordDateKey(checkBatch[0]);
      const sortedDates = [...uniqueDates].sort();
      const oldestDate = sortedDates[0];

      console.debug('[fetchRecordsUntilCompleteDays] date boundary check', {
        nextDate,
        oldestDate,
        willExit: nextDate !== oldestDate,
      });

      if (nextDate !== oldestDate) {
        console.debug(
          '[fetchRecordsUntilCompleteDays] exiting: date boundary reached',
        );
        break;
      }

      console.debug(
        '[fetchRecordsUntilCompleteDays] continuing: next record same date as oldest',
      );
    }
  }

  const grouped = groupRecordsByDate(allRecords);
  const sortedDates = Object.keys(grouped).sort((a, b) => b.localeCompare(a));

  if (sortedDates.length > minDays) {
    return truncateToDates(
      allRecords,
      new Set(sortedDates.slice(0, minDays)),
      existingOffset,
      hasMore,
    );
  }

  if (
    hasMore &&
    completeDates.size >= 1 &&
    completeDates.size < sortedDates.length
  ) {
    console.debug(
      '[fetchRecordsUntilCompleteDays] truncating to complete days at end',
      {
        completeDates: completeDates.size,
        totalDates: sortedDates.length,
      },
    );
    return truncateToDates(allRecords, completeDates, existingOffset, hasMore);
  }

  return { records: grouped, hasMore, lastOffset: offset };
}

type QueryResult = {
  records: RecordsByDate;
  lastOffset: number;
  hasMore: boolean;
};

export type QueryRequest = {
  query: string;
  filters: TimelineFilters;
  userId: string;
};

export type QueryState = {
  /** Used to ignore results from older requests. */
  requestId: number;
  /** The search and filters that the user asked for. */
  request: QueryRequest | undefined;
  /** True once there are results to show. */
  initialized: boolean;
} & (
  | {
      status: QueryStatus.LOADING;
      /** Results to show while loading, which can be from the last search. */
      data: RecordsByDate | undefined;
    }
  | { status: QueryStatus.ERROR }
  | {
      status:
        | QueryStatus.SUCCESS
        | QueryStatus.COMPLETE_HIDE_LOAD_MORE
        | QueryStatus.LOAD_MORE_ERROR;
      data: RecordsByDate;
      /** Where the next page starts. */
      lastOffset: number;
    }
  | {
      status: QueryStatus.LOADING_MORE;
      /** Results for the next page that have loaded so far. */
      partial: RecordsByDate | undefined;
      data: RecordsByDate;
      lastOffset: number;
    }
);

export type QueryAction =
  | { type: 'START_INITIAL_LOAD'; requestId: number; request: QueryRequest }
  | { type: 'START_LOAD_MORE'; requestId: number; lastOffset: number }
  | {
      type: 'RECEIVE_PARTIAL_RESULTS';
      requestId: number;
      records: RecordsByDate;
    }
  | ({ type: 'QUERY_SUCCESS'; requestId: number } & QueryResult)
  | { type: 'QUERY_ERROR'; requestId: number };

export const initialState: QueryState = {
  requestId: 0,
  request: undefined,
  initialized: false,
  status: QueryStatus.LOADING,
  data: undefined,
};

export function canLoadMore(state: QueryState): state is QueryState & {
  status: QueryStatus.SUCCESS | QueryStatus.LOAD_MORE_ERROR;
} {
  return (
    state.status === QueryStatus.SUCCESS ||
    state.status === QueryStatus.LOAD_MORE_ERROR
  );
}

/** Returns the records on screen if they belong to this user. */
function getExistingRecords(
  state: QueryState,
  userId: string,
): RecordsByDate | undefined {
  return 'data' in state && state.request?.userId === userId
    ? state.data
    : undefined;
}

/**
 * Updates the timeline when records load. Each action only works from the
 * states listed here and does nothing from any other state.
 *
 * - START_INITIAL_LOAD: any state -> LOADING
 * - START_LOAD_MORE: SUCCESS | LOAD_MORE_ERROR -> LOADING_MORE
 * - RECEIVE_PARTIAL_RESULTS: stays LOADING | LOADING_MORE
 * - QUERY_SUCCESS: LOADING | LOADING_MORE -> SUCCESS | COMPLETE_HIDE_LOAD_MORE
 * - QUERY_ERROR: LOADING -> ERROR, LOADING_MORE -> LOAD_MORE_ERROR
 */
export function queryReducer(
  state: QueryState,
  action: QueryAction,
): QueryState {
  const { requestId, initialized, request } = state;
  if (
    action.type !== 'START_INITIAL_LOAD' &&
    action.type !== 'START_LOAD_MORE' &&
    action.requestId !== requestId
  ) {
    console.debug('useRecordQuery: ignoring stale response');
    return state;
  }

  switch (action.type) {
    case 'START_INITIAL_LOAD':
      return {
        requestId: action.requestId,
        initialized,
        request: action.request,
        status: QueryStatus.LOADING,
        data: getExistingRecords(state, action.request.userId),
      };

    case 'START_LOAD_MORE':
      if (!canLoadMore(state) || state.lastOffset !== action.lastOffset)
        return state;
      return {
        requestId: action.requestId,
        initialized,
        request,
        status: QueryStatus.LOADING_MORE,
        data: state.data,
        lastOffset: state.lastOffset,
        partial: undefined,
      };

    case 'RECEIVE_PARTIAL_RESULTS':
      if (state.status === QueryStatus.LOADING) {
        return { ...state, initialized: true, data: action.records };
      }
      if (state.status === QueryStatus.LOADING_MORE) {
        return { ...state, partial: action.records };
      }
      return state;

    case 'QUERY_SUCCESS':
      if (
        state.status !== QueryStatus.LOADING &&
        state.status !== QueryStatus.LOADING_MORE
      ) {
        return state;
      }
      return {
        requestId,
        initialized: true,
        request,
        status: action.hasMore
          ? QueryStatus.SUCCESS
          : QueryStatus.COMPLETE_HIDE_LOAD_MORE,
        data:
          state.status === QueryStatus.LOADING_MORE
            ? mergeRecordsByDate(state.data, action.records)
            : action.records,
        lastOffset: action.lastOffset,
      };

    case 'QUERY_ERROR':
      if (state.status === QueryStatus.LOADING) {
        return { requestId, initialized, request, status: QueryStatus.ERROR };
      }
      if (state.status === QueryStatus.LOADING_MORE) {
        return {
          requestId,
          initialized,
          request,
          status: QueryStatus.LOAD_MORE_ERROR,
          data: state.data,
          lastOffset: state.lastOffset,
        };
      }
      return state;
  }
}

async function executeGroupedQuery(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  minCompleteDays: number,
  offset: number,
  filters: TimelineFilters,
  onPartialResults: (records: RecordsByDate) => void,
): Promise<QueryResult> {
  console.debug('useRecordQuery: grouped view', { offset });

  const result = await fetchRecordsUntilCompleteDays(
    db,
    userId,
    minCompleteDays,
    offset,
    3000,
    (partial) => onPartialResults(partial.records),
    filters,
  );

  console.debug('useRecordQuery: grouped result', {
    days: Object.keys(result.records).length,
    hasMore: result.hasMore,
    lastOffset: result.lastOffset,
  });

  return {
    records: result.records,
    lastOffset: result.lastOffset,
    hasMore: result.hasMore,
  };
}

async function executeSearchQuery(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  query: string,
  offset: number,
  filters: TimelineFilters,
): Promise<QueryResult> {
  const page = offset / PAGE_SIZE;
  console.debug('useRecordQuery: search query', { query, page });

  const records = await fetchRecords(db, userId, query, page, filters);

  const recordCount = Object.values(records).reduce(
    (sum, arr) => sum + arr.length,
    0,
  );
  const hasMore = recordCount >= PAGE_SIZE;

  console.debug('useRecordQuery: search result', {
    recordCount,
    hasMore,
    page,
  });

  return { records, lastOffset: offset + PAGE_SIZE, hasMore };
}

/**
 * Manages record fetching for the timeline view with two distinct modes:
 *
 * **Grouped View** (no query): Fetches records grouped by date with incremental loading.
 * Uses a 3-second timeout with the following behavior:
 * - Normal: Fetches until `minCompleteDays` complete days are loaded
 * - Timeout with 1+ complete days: Returns only complete days immediately
 * - Timeout with 0 complete days: Emits partial results while continuing to fetch
 *
 * A day is "complete" when we've confirmed no more records exist for that date
 * (by seeing a record from a different date in the sorted results).
 *
 * **Search View** (with query): Fetches records matching the query with pagination.
 *
 * @param query - Search query string. Empty string triggers grouped view mode.
 * @param filters - Record types and date range applied in both modes. Pass a
 * stable object (e.g. from useState); a new object re-runs the query.
 * @param minCompleteDays - Minimum number of complete days to fetch in grouped view (default: 3)
 * @returns The records to show grouped by date, the status of the query, and
 * functions to load more records or try again.
 */
export function useRecordQuery(
  query: string,
  filters: TimelineFilters = NO_FILTERS,
  minCompleteDays = 3,
): {
  data: RecordsByDate | undefined;
  status: QueryStatus;
  initialized: boolean;
  loadNextPage: () => void;
  retry: () => void;
  showIndividualItems: boolean;
} {
  const db = useRxDb();
  const user = useUser();
  const requestIdRef = useRef(0);

  const [state, dispatch] = useReducer(queryReducer, initialState);

  // the records in state are from an earlier search
  const isStale =
    state.request?.query !== query ||
    state.request.filters !== filters ||
    state.request.userId !== user.id;

  const execQuery = useCallback(
    async (loadMore: boolean, from?: QueryRequest, fromOffset = 0) => {
      let lastOffset = 0;
      if (loadMore) {
        if (isStale || !canLoadMore(state) || state.request !== from) return;
        lastOffset = fromOffset;
      }
      const requestId = ++requestIdRef.current;
      dispatch(
        loadMore
          ? { type: 'START_LOAD_MORE', requestId, lastOffset }
          : {
              type: 'START_INITIAL_LOAD',
              requestId,
              request: { query, filters, userId: user.id },
            },
      );

      try {
        const result = query
          ? await executeSearchQuery(db, user.id, query, lastOffset, filters)
          : await executeGroupedQuery(
              db,
              user.id,
              minCompleteDays,
              lastOffset,
              filters,
              (records) =>
                dispatch({
                  type: 'RECEIVE_PARTIAL_RESULTS',
                  requestId,
                  records,
                }),
            );
        dispatch({ type: 'QUERY_SUCCESS', requestId, ...result });
      } catch (e) {
        console.error(e);
        dispatch({ type: 'QUERY_ERROR', requestId });
      }
    },
    [db, user.id, query, filters, minCompleteDays, state, isStale],
  );

  const execQueryRef = useRef(execQuery);
  execQueryRef.current = execQuery;

  const stateRef = useRef(state);
  stateRef.current = state;

  const loadMoreLater = useDebounceCallback(
    (from: QueryRequest | undefined, fromOffset: number) =>
      execQueryRef.current(true, from, fromOffset),
    300,
  );

  // remember which search the user asked to load more of, because the search
  // can change before the delay is over
  const loadNextPage = useCallback(() => {
    const current = stateRef.current;
    if (canLoadMore(current)) {
      loadMoreLater(current.request, current.lastOffset);
    }
  }, [loadMoreLater]);

  const retry = useCallback(() => {
    execQueryRef.current(false);
  }, []);

  useEffect(() => {
    execQueryRef.current(false);
  }, [query, filters, user.id]);

  const data = useMemo(() => {
    if (isStale) return getExistingRecords(state, user.id);
    if (state.status === QueryStatus.ERROR) return undefined;
    if (state.status === QueryStatus.LOADING_MORE && state.partial) {
      return mergeRecordsByDate(state.data, state.partial);
    }
    return state.data;
  }, [state, isStale, user.id]);

  return {
    data,
    status: isStale ? QueryStatus.LOADING : state.status,
    initialized: state.initialized,
    loadNextPage,
    retry,
    showIndividualItems: !!query,
  };
}
