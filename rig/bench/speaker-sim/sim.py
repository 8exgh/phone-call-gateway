"""Speaker similarity: cosine between GE2E speaker embeddings of a reference and other recordings."""
import sys, json
from pathlib import Path
import numpy as np
from resemblyzer import VoiceEncoder, preprocess_wav

enc = VoiceEncoder("cpu", verbose=False)
ref = Path(sys.argv[1])
e_ref = enc.embed_utterance(preprocess_wav(ref))
out = {}
for p in sys.argv[2:]:
    e = enc.embed_utterance(preprocess_wav(Path(p)))
    out[Path(p).name] = round(float(np.dot(e_ref, e)), 3)
print(json.dumps(out))
