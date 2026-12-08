import { Alert, Button, Modal, Select, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { errorMessage } from '../../common/utils/errorMessage';
import bffApi from '../../core/api/bff';
import type { IProjectSummary } from '../../core/api/interfaces';
import { createBridgeRequestKey } from '../McpBridge/bridgeRequestKey';
import { projectLearningApi } from './api';
import type { ILearningTransferResult } from './interfaces';

interface IProps {
    open: boolean;
    sourceProjectId: string;
    unit: { type: 'candidate' | 'experience'; id: string; title: string } | null;
    onClose: () => void;
    onDone: () => void;
}

async function allProjects(): Promise<IProjectSummary[]> {
    const projects: IProjectSummary[] = [];
    for (let page = 1; ; page += 1) {
        const result = await bffApi.listProjects({ page, size: 100, query: '' });
        projects.push(...result.items);
        if (result.page * result.size >= result.total) {
            return projects;
        }
        if (!result.items.length) {
            throw new Error('Список проектов изменился во время загрузки.');
        }
    }
}
/**
 * FR-504: point transfer of one experience/knowledge unit from this project (the source) into a
 * chosen target project. The unit lands in the target as a candidate (never approved) with
 * provenance; the source project is not modified.
 */
export function LearningTransferModal(props: IProps): JSX.Element {
    const [projects, setProjects] = useState<IProjectSummary[]>([]);
    const [targetId, setTargetId] = useState<string>();
    const [busy, setBusy] = useState(false),
        [error, setError] = useState(''),
        [done, setDone] = useState<ILearningTransferResult | null>(null);
    useEffect(() => {
        if (!props.open) {
            return;
        }
        setProjects([]);
        setTargetId(undefined);
        setError('');
        setDone(null);
        let cancelled = false;
        allProjects()
            .then((all) => {
                if (!cancelled) setProjects(all.filter((item) => item.id !== props.sourceProjectId));
            })
            .catch((cause) => {
                if (!cancelled) setError(errorMessage(cause, 'Не удалось загрузить список проектов.'));
            });
        return () => {
            cancelled = true;
        };
    }, [props.open, props.sourceProjectId]);
    const submit = async (): Promise<void> => {
        if (!props.unit || !targetId) {
            return;
        }
        setBusy(true);
        setError('');
        try {
            // The CAS revision belongs to the TARGET project — read it fresh, then transfer.
            const target = await projectLearningApi.read(targetId);
            const result = await projectLearningApi.transfer(targetId, {
                requestKey: createBridgeRequestKey(),
                expectedRevision: target.revision,
                sourceProjectId: props.sourceProjectId,
                units: [{ type: props.unit.type, id: props.unit.id }],
            });
            setDone(result.result);
            props.onDone();
        } catch (cause) {
            setError(errorMessage(cause, 'Не удалось перенести единицу.'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <Modal
            title="Перенос в другой проект"
            open={props.open}
            onCancel={props.onClose}
            footer={
                done ? (
                    <Button onClick={props.onClose}>Готово</Button>
                ) : (
                    <Space>
                        <Button
                            type="primary"
                            loading={busy}
                            disabled={!targetId}
                            onClick={() => void submit()}
                        >
                            Перенести
                        </Button>
                        <Button disabled={busy} onClick={props.onClose}>
                            Отмена
                        </Button>
                    </Space>
                )
            }
        >
            {!props.unit ? null : (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                    <Space wrap>
                        <Tag>{props.unit.type === 'candidate' ? 'Знание' : 'Опыт'}</Tag>
                        <Typography.Text strong>{props.unit.title}</Typography.Text>
                    </Space>
                    <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                        Единица будет добавлена в проект-цель как кандидат на одобрении с указанием
                        источника. В этом проекте изменения не вносятся; в проекте-цели действует его
                        собственная политика подтверждений.
                    </Typography.Paragraph>
                    <Select
                        placeholder="Проект-цель"
                        value={targetId}
                        onChange={(value) => setTargetId(value)}
                        style={{ width: '100%' }}
                        showSearch
                        optionFilterProp="label"
                        options={projects.map((item) => ({ value: item.id, label: item.name }))}
                    />
                    {error && (
                        <Alert type="error" showIcon message={error} className="project-learning__policy-error" />
                    )}
                    {done && (
                        <Alert
                            type={done.skipped.length ? 'warning' : 'success'}
                            showIcon
                            message={
                                done.transferred.length
                                    ? 'Перенос выполнен: единица добавлена в проект-цель на одобрении.'
                                    : 'Перенос не выполнен: источник не найден.'
                            }
                            description={
                                done.skipped.length
                                    ? done.skipped.map((item) => item.reason).join('; ')
                                    : undefined
                            }
                        />
                    )}
                </Space>
            )}
        </Modal>
    );
}
