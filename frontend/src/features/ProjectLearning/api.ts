import api from '../../core/api/base';
import type {
    ILearningAnalysis,
    LearningCandidate,
    LearningCheck,
    TLearningCollection,
    LearningExperience,
    LearningHistoryEntry,
    LearningHypothesis,
    ILearningIntent,
    LearningMutationResult,
    LearningOverview,
    ILearningTransferUnit,
    ILearningTransferResult,
} from './interfaces';

export const learningPath = (projectId: string): string =>
    '/api/projects/' + encodeURIComponent(projectId) + '/learning';

/** Every project write carries the original CAS revision and one stable request key. */
export const projectLearningApi = {
    read: (projectId: string): Promise<LearningOverview> =>
        api.get<LearningOverview>(learningPath(projectId)).then((value) => value.data),
    page: (
        projectId: string,
        collection: TLearningCollection,
        before: string,
    ): Promise<{ items: unknown[]; nextCursor: string | null; total: number }> =>
        api.get(learningPath(projectId) + '/' + collection, { params: { before } }).then((value) => value.data),
    experience: (projectId: string, id: string): Promise<LearningExperience> =>
        api
            .get<LearningExperience>(learningPath(projectId) + '/experiences/' + encodeURIComponent(id))
            .then((value) => value.data),
    hypothesis: (projectId: string, id: string): Promise<LearningHypothesis> =>
        api
            .get<LearningHypothesis>(learningPath(projectId) + '/hypotheses/' + encodeURIComponent(id))
            .then((value) => value.data),
    candidate: (projectId: string, id: string): Promise<LearningCandidate> =>
        api
            .get<LearningCandidate>(learningPath(projectId) + '/candidates/' + encodeURIComponent(id))
            .then((value) => value.data),
    checks: (
        projectId: string,
        id: string,
        before: string,
    ): Promise<{ items: LearningCheck[]; nextCursor: string | null; total: number }> =>
        api
            .get(learningPath(projectId) + '/hypotheses/' + encodeURIComponent(id) + '/checks', { params: { before } })
            .then((value) => value.data),
    check: (projectId: string, hypothesisId: string, checkId: string): Promise<LearningCheck> =>
        api
            .get<LearningCheck>(
                learningPath(projectId) +
                    '/hypotheses/' +
                    encodeURIComponent(hypothesisId) +
                    '/checks/' +
                    encodeURIComponent(checkId),
            )
            .then((value) => value.data),
    history: (projectId: string, beforeRevision: number): Promise<LearningHistoryEntry[]> =>
        api
            .get<LearningHistoryEntry[]>(learningPath(projectId) + '/history', { params: { beforeRevision } })
            .then((value) => value.data),
    receipt: (projectId: string, key: string): Promise<LearningMutationResult | null> =>
        api
            .get<LearningMutationResult | null>(learningPath(projectId) + '/requests/' + encodeURIComponent(key))
            .then((value) => value.data)
            .catch((cause: unknown) => {
                if ((cause as { response?: { status?: number } })?.response?.status === 404) return null;
                throw cause;
            }),
    setPolicy: (
        projectId: string,
        value: { requestKey: string; expectedRevision: number; threshold: number },
    ): Promise<LearningMutationResult> =>
        api
            .post<LearningMutationResult>(learningPath(projectId) + '/policy', value, { timeout: 30000 })
            .then((result) => result.data),
    confirmations: (
        projectId: string,
        hypothesisId: string,
    ): Promise<{ threshold: number; independent: number }> =>
        api
            .get<{ threshold: number; independent: number }>(
                learningPath(projectId) + '/hypotheses/' + encodeURIComponent(hypothesisId) + '/confirmations',
            )
            .then((result) => result.data),
    mutate: (intent: ILearningIntent): Promise<LearningMutationResult> => {
        const { command, requestKey, expectedRevision, projectId } = intent;
        const base = learningPath(projectId);
        const suffix =
            command.kind === 'experience'
                ? '/experiences'
                : command.kind === 'hypothesis'
                  ? '/hypotheses'
                  : command.kind === 'check'
                    ? '/hypotheses/' + encodeURIComponent(command.hypothesisId) + '/checks'
                    : command.kind === 'candidate'
                      ? '/candidates'
                      : '/candidates/' + encodeURIComponent(command.candidateId) + '/' + command.kind;
        return api
            .post<LearningMutationResult>(
                base + suffix,
                { ...command.value, requestKey, expectedRevision },
                { timeout: 30000 },
            )
            .then((value) => value.data);
    },
    analyze: (
        projectId: string,
        value: { requestKey: string; expectedRevision: number; experienceIds: string[]; modelId: string },
    ): Promise<ILearningAnalysis> =>
        api
            .post<ILearningAnalysis>(learningPath(projectId) + '/analyses', value, { timeout: 30000 })
            .then((result) => result.data),
    analysis: (projectId: string, analysisId: string): Promise<ILearningAnalysis> =>
        api
            .get<ILearningAnalysis>(learningPath(projectId) + '/analyses/' + encodeURIComponent(analysisId))
            .then((result) => result.data),
    analysisReceipt: (projectId: string, requestKey: string): Promise<ILearningAnalysis> =>
        api
            .get<ILearningAnalysis>(learningPath(projectId) + '/analyses/requests/' + encodeURIComponent(requestKey))
            .then((result) => result.data),
    /** FR-504: point transfer of experience/knowledge units from a source project into this one. */
    transfer: (
        projectId: string,
        value: {
            requestKey: string;
            expectedRevision: number;
            sourceProjectId: string;
            units: ILearningTransferUnit[];
        },
    ): Promise<LearningMutationResult<ILearningTransferResult>> =>
        api
            .post<LearningMutationResult<ILearningTransferResult>>(
                learningPath(projectId) + '/transfer',
                value,
                { timeout: 30000 },
            )
            .then((result) => result.data),
};
