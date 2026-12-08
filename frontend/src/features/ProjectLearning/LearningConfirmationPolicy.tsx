import { Alert, Button, InputNumber, Space, Typography } from 'antd';
import { useState } from 'react';
import { errorMessage } from '../../common/utils/errorMessage';
import { createBridgeRequestKey } from '../McpBridge/bridgeRequestKey';
import { projectLearningApi } from './api';

interface IProps {
    projectId: string;
    threshold: number;
    expectedRevision: number;
    canManage: boolean;
    onSaved: () => void;
}
/**
 * FR-501: per-project confirmation policy — the threshold of independent confirmations that
 * auto-activates a candidate. Set by a project admin; absent policy fails closed to 1.
 */
export function LearningConfirmationPolicy(props: IProps): JSX.Element {
    const [editing, setEditing] = useState(false),
        [value, setValue] = useState<number | null>(props.threshold),
        [busy, setBusy] = useState(false),
        [error, setError] = useState('');
    const save = async (): Promise<void> => {
        if (value === null || value < 1) {
            setError('Порог должен быть целым числом от 1 до 100.');
            return;
        }
        setBusy(true);
        setError('');
        try {
            await projectLearningApi.setPolicy(props.projectId, {
                requestKey: createBridgeRequestKey(),
                expectedRevision: props.expectedRevision,
                threshold: value,
            });
            setEditing(false);
            props.onSaved();
        } catch (cause) {
            setError(errorMessage(cause, 'Не удалось сохранить политику подтверждений'));
        } finally {
            setBusy(false);
        }
    };
    if (!props.canManage)
        return (
            <Typography.Text type="secondary" className="project-learning__policy">
                Политика подтверждений: {props.threshold}{' '}
                {props.threshold === 1 ? 'независимое подтверждение' : 'независимых подтверждений'}
            </Typography.Text>
        );
    return (
        <div className="project-learning__policy">
            <Space wrap size={8} align="center">
                <Typography.Text>Политика подтверждений:</Typography.Text>
                {editing ? (
                    <>
                        <InputNumber
                            min={1}
                            max={100}
                            precision={0}
                            value={value ?? undefined}
                            onChange={(next) => setValue(typeof next === 'number' ? next : null)}
                            aria-label="Порог независимых подтверждений"
                        />
                        <Button size="small" type="primary" loading={busy} onClick={() => void save()}>
                            Сохранить
                        </Button>
                        <Button
                            size="small"
                            disabled={busy}
                            onClick={() => {
                                setValue(props.threshold);
                                setError('');
                                setEditing(false);
                            }}
                        >
                            Отмена
                        </Button>
                    </>
                ) : (
                    <>
                        <Typography.Text strong>{props.threshold}</Typography.Text>
                        <Typography.Text type="secondary">
                            {props.threshold === 1
                                ? 'независимое подтверждение'
                                : 'независимых подтверждений'}
                        </Typography.Text>
                        <Button
                            size="small"
                            onClick={() => {
                                setValue(props.threshold);
                                setEditing(true);
                            }}
                        >
                            Изменить
                        </Button>
                    </>
                )}
            </Space>
            {error && (
                <Alert
                    className="project-learning__policy-error"
                    type="error"
                    showIcon
                    message={error}
                />
            )}
        </div>
    );
}
