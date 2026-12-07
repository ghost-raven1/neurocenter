import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../../common/utils/errorMessage';
import { useAuthRequestOwner } from '../../UserBlock/hooks/useAuthRequestOwner';
import { modelCatalogApi } from '../api';
import { modelHostingBusy } from '../modelCatalogState';
import type { ICatalogModel, IModelHosting, TModelHostingAction } from '../interfaces';

/** Свежий объект каталога перечитывает серверный статус; закрытие карточки не прерывает операцию. */
export function useModelHosting(model: ICatalogModel, onSettled?: () => Promise<void>) {
    const { captureOwner } = useAuthRequestOwner();
    const [hosting, setHosting] = useState<IModelHosting | null>(null);
    const [loading, setLoading] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState('');
    const request = useRef(0);
    const notified = useRef('');
    const settledCallback = useRef(onSettled);
    settledCallback.current = onSettled;
    const lock = useRef(false);
    const reading = useRef(false);
    const mounted = useRef(false);
    const queued = useRef(false);
    const scope = `${model.id}:${model.revision}`;
    const currentScope = useRef(scope);
    const loadedScope = useRef(scope);
    currentScope.current = scope;
    const latestRefresh = useRef<() => Promise<void>>(async () => undefined);
    const refresh = useCallback(async (): Promise<void> => {
        const owns = captureOwner();
        if (!owns()) return;
        if (lock.current || reading.current) {
            queued.current = true;
            return;
        }
        reading.current = true;
        const generation = ++request.current;
        const current = (): boolean => owns() && generation === request.current && currentScope.current === scope;
        setLoading(true);
        try {
            const value = await modelCatalogApi.hosting(model.id);
            if (current()) {
                loadedScope.current = scope;
                setHosting(value);
                setError('');
                // Hosting status cannot authorize chat: refresh the catalog's verified identity once per result.
                const settled = value.operation?.state === 'completed' || value.operation?.state === 'failed';
                const missingPin = model.runtime === 'ollama' ? !model.manifestSha256 : !model.verificationSha256;
                const resultKey = JSON.stringify([model.id, value.operation?.id, value.state, value.checkedAt]);
                if (
                    !modelHostingBusy(value) &&
                    (settled || (value.state === 'ready' && missingPin)) &&
                    settledCallback.current &&
                    notified.current !== resultKey
                ) {
                    notified.current = resultKey;
                    await settledCallback.current();
                }
            }
        } catch (cause) {
            if (current()) setError(errorMessage(cause, 'Не удалось проверить состояние хостинга.'));
        } finally {
            reading.current = false;
            if (current()) setLoading(false);
            if (queued.current && mounted.current) {
                queued.current = false;
                void latestRefresh.current();
            }
        }
    }, [model, scope, captureOwner]);
    latestRefresh.current = refresh;
    useEffect(() => {
        mounted.current = true;
        setHosting(null);
        setError('');
        setSubmitting(false);
        void refresh();
        return () => {
            mounted.current = false;
            queued.current = false;
            request.current++;
        };
    }, [refresh]);
    const currentHosting = loadedScope.current === scope ? hosting : null;
    const busy = modelHostingBusy(currentHosting);
    useEffect(() => {
        if (!busy) return;
        const timer = setInterval(() => {
            void refresh();
        }, 2000);
        return () => clearInterval(timer);
    }, [busy, refresh]);
    const operate = async (action: TModelHostingAction): Promise<void> => {
        const owns = captureOwner();
        if (!owns() || lock.current || (busy && action !== 'cancel')) return;
        lock.current = true;
        const generation = ++request.current;
        setSubmitting(true);
        setError('');
        const current = (): boolean => owns() && generation === request.current && currentScope.current === scope;
        try {
            const value = await modelCatalogApi.operate(model, action);
            if (current()) {
                loadedScope.current = scope;
                setHosting(value);
            }
        } catch (cause) {
            if (current()) setError(errorMessage(cause, 'Не удалось запустить операцию с моделью.'));
        } finally {
            lock.current = false;
            if (current()) setSubmitting(false);
            if (queued.current && mounted.current) {
                queued.current = false;
                void latestRefresh.current();
            }
        }
    };
    return { hosting: currentHosting, loading, busy: busy || submitting, error, refresh, operate };
}
