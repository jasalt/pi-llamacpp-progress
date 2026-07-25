# llamacpp-progress

[Pi coding agent](https://github.com/earendil-works/pi) extension showing prompt processing metrics from [llama.cpp](https://github.com/ggml-org/llama.cpp) server (or [Ramalama](https://github.com/containers/ramalama)).

Extension is enabled with `/llamacpp-progress` command which also supports some args (`on|off|stats|widget`) that control how the prompt processing data is shown (the parts with lightning symbol ⚡).

<img width="840" height="302" alt="demo" src="https://github.com/user-attachments/assets/36b50b10-e97b-4642-b3e5-859c9236aedc" />

Without this extension the only UI feedback during prompt processing is the "Working..." spinner while more detailed status is updated in llama.cpp server logs.

## Install

### From Git (recommended)

```bash
pi install https://github.com/jasalt/pi-llamacpp-progress
```

Or with an explicit `git:` prefix and optional version ref:

```bash
pi install git:github.com/jasalt/pi-llamacpp-progress
pi install git:github.com/jasalt/pi-llamacpp-progress@v1.0.0
```

To install for a specific project only (writes to `.pi/settings.json`):

```bash
pi install -l https://github.com/jasalt/pi-llamacpp-progress
```

### Try without installing

```bash
pi -e git:github.com/jasalt/pi-llamacpp-progress
```

### Remove

```bash
pi remove https://github.com/jasalt/pi-llamacpp-progress
```

## Background

llama.cpp streams prompt processing data when called with extra request parameter `"return_progress": true` which is not utilized out of the box. 

Example payload:

```
curl --request POST --url "http://localhost:11434/completion" --header "Content-Type: application/json" --data '{  
    "prompt": "Output lorem ipsum",  
    "stream": true,  
    "return_progress": true,  
    "max_tokens": 50, "model": "huggingface-deepreinforce-ai-Ornith-1.0-35B-GGUF-Q5_K_M"
  }'
```

Example response stream where first two lines contain prompt processing data that this extension shows:

```
data: {"index":0,"content":"","tokens":[0],"stop":false,"id_slot":-1,"tokens_predicted":0,"tokens_evaluated":3,"prompt_progress":{"total":3,"cache":0,"processed":0,"time_ms":0}}
data: {"index":0,"content":"","tokens":[0],"stop":false,"id_slot":-1,"tokens_predicted":0,"tokens_evaluated":3,"prompt_progress":{"total":3,"cache":0,"processed":3,"time_ms":5}}
data: {"index":0,"content":" text","tokens":[1414],"stop":false,"id_slot":-1,"tokens_predicted":1,"tokens_evaluated":3}
data: {"index":0,"content":" with","tokens":[440],"stop":false,"id_slot":-1,"tokens_predicted":2,"tokens_evaluated":3}
data: {"index":0,"content":" the","tokens":[279],"stop":false,"id_slot":-1,"tokens_predicted":3,"tokens_evaluated":3}
...
```

## Vibe coding disclaimer

The code was generated and reviewed with budget open-weight LLMs without proper human review.

## License

MIT licensed
