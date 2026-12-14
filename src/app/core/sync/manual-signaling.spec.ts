import { ManualSignalingTransport, decodeSignalCode } from './manual-signaling';

describe('ManualSignalingTransport', () => {
  const transport = new ManualSignalingTransport();

  it('encodes and decodes personal offer and answer codes cleanly', async () => {
    const sampleSdp = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
    const offerCode = await transport.createOffer({ kind: 'personal' }, sampleSdp, 'dev-host');

    expect(offerCode.startsWith('shurly1:')).toBe(true);

    // Tolerates whitespace/newlines added by chat apps or email wrapping
    const wrapped = `${offerCode.slice(0, 20)}\n  ${offerCode.slice(20)}  `;
    const decodedOffer = await transport.acceptOffer(wrapped);
    expect(decodedOffer).toEqual({
      version: 1,
      kind: 'offer',
      scope: { kind: 'personal' },
      sdp: sampleSdp,
      senderDeviceId: 'dev-host',
    });

    const answerCode = await transport.createAnswer({ kind: 'personal' }, sampleSdp, 'dev-peer');
    const decodedAnswer = await transport.acceptAnswer(answerCode);
    expect(decodedAnswer.kind).toBe('answer');
    expect(decodedAnswer.senderDeviceId).toBe('dev-peer');
  });

  it('preserves collection scope metadata in encoded codes', async () => {
    const code = await transport.createOffer(
      {
        kind: 'collection',
        collectionId: 'col-123',
        collectionLabel: 'Frontend Gems',
        collectionDescription: 'Curated frontend links',
      },
      'v=0\r\nsdp-body',
      'dev-1',
    );

    const decoded = await decodeSignalCode(code);
    expect(decoded.scope).toEqual({
      kind: 'collection',
      collectionId: 'col-123',
      collectionLabel: 'Frontend Gems',
      collectionDescription: 'Curated frontend links',
    });
  });

  it('rejects mismatched offer/answer kinds and malformed codes', async () => {
    const offerCode = await transport.createOffer({ kind: 'personal' }, 'v=0\r\noffer');
    const answerCode = await transport.createAnswer({ kind: 'personal' }, 'v=0\r\nanswer');

    await expect(transport.acceptAnswer(offerCode)).rejects.toThrow(/invite code/i);
    await expect(transport.acceptOffer(answerCode)).rejects.toThrow(/reply code/i);
    await expect(transport.acceptOffer('not-a-valid-code')).rejects.toThrow(/shurly1:/i);
  });
});
