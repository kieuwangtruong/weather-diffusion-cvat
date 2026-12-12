"""HTTP routes of the CVAT link (app.cvat): log in, create a project, push reviewed images.

Endpoints
    GET  /api/cvat/config       -> {"default_url", "allowed_urls"}
    POST /api/cvat/auth-check   -> log in; returns the user, their projects and the token to use
                                   from then on (a password is only ever sent here)
    POST /api/cvat/projects     -> create a project with the BDD100K labels and the QC tags
    POST /api/cvat/export-task  -> create a task in a project, upload images, boxes and tags
    POST /api/cvat/coco-zip     -> the same content as a COCO 1.0 zip, without CVAT

Nothing is stored: every request carries the caller's own CVAT token. The routes need no GPU, so
they are served by app.main and, on their own, by app.cvat_bridge.
"""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from app.cvat import (
    CvatAuthPayload,
    CvatClient,
    CvatError,
    CvatExportRequest,
    CvatItemInput,
    Transport,
    allowed_cvat_urls,
    build_coco_backup_zip,
    default_cvat_url,
    prepare_frames,
    urllib_transport,
)

router = APIRouter(prefix="/api/cvat", tags=["cvat"])


def get_cvat_transport() -> Transport:
    """HTTP transport for CVAT calls (tests override it with a fake transport)."""
    return urllib_transport


CvatTransport = Annotated[Transport, Depends(get_cvat_transport)]


class CvatProjectRequest(CvatAuthPayload):
    name: str = Field(min_length=1, max_length=256)


class CvatZipRequest(BaseModel):
    items: list[CvatItemInput] = Field(min_length=1, max_length=200)


@router.get("/config")
def cvat_config():
    return {"default_url": default_cvat_url(), "allowed_urls": allowed_cvat_urls()}


@router.post("/auth-check")
def cvat_auth_check(payload: CvatAuthPayload, transport: CvatTransport):
    try:
        client, user = CvatClient.authenticate(payload, transport=transport)
        projects = client.list_projects()
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return {
        "authenticated": True,
        "cvat_url": client.base_url,
        "token": client.auth_header,
        "user": {"id": user.get("id"), "username": user.get("username")},
        "projects": projects,
    }


@router.post("/projects", status_code=201)
def cvat_create_project(payload: CvatProjectRequest, transport: CvatTransport):
    try:
        client, _ = CvatClient.authenticate(payload, transport=transport)
        return client.create_project(payload.name)
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e


@router.post("/export-task")
def cvat_export_task(payload: CvatExportRequest, transport: CvatTransport):
    try:
        client, user = CvatClient.authenticate(payload, transport=transport)
        result = client.push_task(
            project_id=payload.project_id,
            project_name=payload.project_name,
            task_name=payload.task_name,
            image_quality=payload.image_quality,
            frames=prepare_frames(payload.items),
        )
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return {**result, "username": user.get("username")}


@router.post("/coco-zip")
def cvat_coco_zip(payload: CvatZipRequest):
    try:
        archive = build_coco_backup_zip(prepare_frames(payload.items))
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return Response(
        content=archive,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="weathergen-cvat-coco.zip"'},
    )
