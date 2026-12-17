// Tests for agent/providers/vertex-decisions.mjs: question builders, Vertex AI IAM global
// endpoint requests, telemetry logging, and fail-open behavior on errors or malformed inputs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DECISIONS_MODEL,
  DEFAULT_DECISIONS_LOCATION,
  noulQuestion,
  choiceQuestion,
  scoreQuestion,
  readNoulScore,
  readChoiceAnswer,
  readScoreAnswer,
  createVertexDecisions,
} from '../../../agent/providers/vertex-decisions.mjs';

describe('question builders', () => {
  it('builds typed noul, choice, and score questions', () => {
    assert.deepEqual(
      noulQuestion('Is it valid?', { trueDescription: 'Yes', falseDescription: 'No' }),
      {
        type: 'noul',
        instructions: 'Is it valid?',
        criteria: { true_description: 'Yes', false_description: 'No' },
      },
    );
    assert.deepEqual(noulQuestion('Minimal'), { type: 'noul', instructions: 'Minimal' });
    assert.deepEqual(
      choiceQuestion('Route?', { a: 'Option A', b: 'Option B' }),
      { type: 'choice', instructions: 'Route?', criteria: { a: 'Option A', b: 'Option B' } },
    );
    assert.deepEqual(
      scoreQuestion('Quality?', ['Bad', 'Good']),
      { type: 'score', instructions: 'Quality?', criteria: ['Bad', 'Good'] },
    );
  });

  it('extracts noul and choice answer formats cleanly', () => {
    assert.equal(readNoulScore({ type: 'noul', noul: 0.98, confidence: 0.98 }), 0.98);
    assert.equal(readNoulScore({ score: 0.42 }), 0.42);
    assert.equal(readNoulScore(null), null);

    assert.deepEqual(
      readChoiceAnswer({
        type: 'choice',
        choice: 'approve',
        confidence: 0.97,
        probabilities: { approve: 0.97, reject: 0.02, unrelated: 0.01 },
      }),
      { choice: 'approve', confidence: 0.97, probabilities: { approve: 0.97, reject: 0.02, unrelated: 0.01 } },
    );
    assert.deepEqual(
      readChoiceAnswer({ choice: 'b', scores: { a: 0.1, b: 0.9 } }),
      { choice: 'b', confidence: 0.9, probabilities: { a: 0.1, b: 0.9 } },
    );

    assert.deepEqual(
      readScoreAnswer({
        type: 'score',
        score: 2.84,
        confidence: 0.82,
        probabilities: { 0: 0.01, 1: 0.01, 2: 0.13, 3: 0.85 },
      }),
      { score: 2.84, confidence: 0.82, probabilities: { 0: 0.01, 1: 0.01, 2: 0.13, 3: 0.85 } },
    );
    assert.deepEqual(readScoreAnswer(null), { score: null, confidence: null, probabilities: {} });
  });
});

describe('createVertexDecisions', () => {
  it('requires projectId and builds the global Vertex decisions URL by default', () => {
    assert.throws(() => createVertexDecisions({}), /projectId is required/);
    const client = createVertexDecisions({ projectId: 'your-gcp-project', getAccessToken: async () => 'tok' });
    assert.equal(
      client.url,
      `https://aiplatform.googleapis.com/v1beta1/projects/your-gcp-project/locations/${DEFAULT_DECISIONS_LOCATION}/decisions`,
    );
    assert.equal(client.model, DEFAULT_DECISIONS_MODEL);
  });

  it('posts IAM bearer request, parses answers & usage, and logs TELEMETRY decisions_usage', async () => {
    const calls = [];
    const logs = [];
    let tick = 1000;
    const client = createVertexDecisions({
      projectId: 'your-gcp-project',
      getAccessToken: async () => 'iam-oauth-token',
      now: () => (tick += 75),
      logger: (lvl, msg) => logs.push([lvl, msg]),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            answers: { q1: { type: 'noul', noul: 0.96, confidence: 0.96 } },
            usage: { total_input_tokens: 412, total_output_tokens: 0 },
          }),
        };
      },
    });

    const res = await client.decide({
      input: 'evidence',
      questions: { q1: noulQuestion('OK?') },
      stage: 'cerebellum_verify',
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer iam-oauth-token');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      model: 'gemini-decision-2',
      input: 'evidence',
      questions: { q1: { type: 'noul', instructions: 'OK?' } },
    });
    assert.equal(res.ok, true);
    assert.equal(res.answers.q1.noul, 0.96);
    assert.equal(res.usage.total_input_tokens, 412);
    assert.equal(res.durationMs, 75);
    assert.ok(logs.some(([lvl, m]) => lvl === 'INFO' && /TELEMETRY decisions_usage stage=cerebellum_verify model=gemini-decision-2 input=412 questions=1 duration=75ms/.test(m)));
  });

  it('fails open with { ok: false } on HTTP error, network throw, or invalid arguments', async () => {
    const logs = [];
    const client = createVertexDecisions({
      projectId: 'your-gcp-project',
      getAccessToken: async () => 'tok',
      logger: (lvl, msg) => logs.push([lvl, msg]),
      fetch: async () => ({
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: { message: 'Service unavailable' } }),
      }),
    });

    const badInput = await client.decide({ input: '   ', questions: { q1: noulQuestion('x') } });
    assert.equal(badInput.ok, false);

    const badQuestions = await client.decide({ input: 'x', questions: {} });
    assert.equal(badQuestions.ok, false);

    const httpFail = await client.decide({ input: 'x', questions: { q1: noulQuestion('y') }, stage: 'test' });
    assert.equal(httpFail.ok, false);
    assert.equal(httpFail.status, 503);
    assert.match(httpFail.error, /Service unavailable/);

    const throwing = createVertexDecisions({
      projectId: 'your-gcp-project',
      getAccessToken: async () => { throw new Error('metadata timeout'); },
      logger: () => {},
    });
    const netFail = await throwing.decide({ input: 'x', questions: { q1: noulQuestion('y') } });
    assert.equal(netFail.ok, false);
    assert.match(netFail.error, /metadata timeout/);
  });
});
