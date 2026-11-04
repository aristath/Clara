"""Krea2 ComfyUI graph. All selected weights come from the frozen request/config."""


def krea_workflow(settings, job_id, references, config):
    graph = {}

    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}

    if settings["model"].endswith(".gguf"):
        node(1, "UnetLoaderGGUF", unet_name=settings["model"])
    else:
        node(1, "UNETLoader", unet_name=settings["model"], weight_dtype="default")
    node(2, "CLIPLoader", clip_name=config["encoder"], type="krea2", device="default")
    node(3, "VAELoader", vae_name=config["vae"])
    model = ["1", 0]
    adapters = settings["adapters"]
    for key, adapter in enumerate(adapters, 40):
        node(
            key,
            "LoraLoaderModelOnly",
            model=model,
            lora_name=adapter["filename"],
            strength_model=adapter["strength"],
        )
        model = [str(key), 0]
    if references:
        node(
            20,
            "LoraLoaderModelOnly",
            model=model,
            lora_name=config["reid"],
            strength_model=settings["reid_strength"],
        )
        model = ["20", 0]
        node(11, "LoadImage", image=references[0])
        node(
            12,
            "ImageScaleToTotalPixels",
            image=["11", 0],
            upscale_method="area",
            megapixels=min(settings["width"] * settings["height"], 1024**2) / 1024**2,
            resolution_steps=16,
        )
        for key, prompt in [(4, settings["prompt"]), (5, settings["negative_prompt"])]:
            node(
                key,
                "TextEncodeKrea2OstrisEdit",
                clip=["2", 0],
                prompt=prompt,
                vae=["3", 0],
                image1=["12", 0],
            )
    else:
        node(4, "CLIPTextEncode", clip=["2", 0], text=settings["prompt"])
        node(5, "CLIPTextEncode", clip=["2", 0], text=settings["negative_prompt"])
    if settings.get("style"):
        style = settings["style"]
        node(
            30,
            "LoraLoaderModelOnly",
            model=model,
            lora_name=style["filename"],
            strength_model=style["strength"],
        )
        model = ["30", 0]
    if references:
        node(21, "Krea2OstrisEditModelPatch", model=model, kv_cache=True)
        model = ["21", 0]
    node(
        6,
        "EmptySD3LatentImage" if references else "EmptyLatentImage",
        width=settings["width"],
        height=settings["height"],
        batch_size=1,
    )
    node(15, "RandomNoise", noise_seed=settings["seed"])
    node(
        16, "CFGGuider", model=model, positive=["4", 0], negative=["5", 0], cfg=settings["guidance"]
    )
    node(17, "KSamplerSelect", sampler_name=settings["sampler"])
    node(
        18,
        "BasicScheduler",
        model=model,
        scheduler=settings["scheduler"],
        steps=settings["steps"],
        denoise=1.0,
    )
    node(26, "ClipProjFree", scope="all models", after=["16", 0])
    node(
        7,
        "SamplerCustomAdvanced",
        noise=["15", 0],
        guider=["26", 0],
        sampler=["17", 0],
        sigmas=["18", 0],
        latent_image=["6", 0],
    )
    node(27, "ClipProjFree", scope="all models", after=["7", 0])
    node(8, "VAEDecode", samples=["27", 0], vae=["3", 0])
    node(9, "SaveImage", images=["8", 0], filename_prefix=job_id + "/image")
    return graph
