const mongoose = require("mongoose");
const Repository = require("../models/repoModel");
const User = require("../models/userModel");
const Issue = require("../models/issueModel");

async function createRepository(req, res) {
  const { name, issues, content, description, visibility } = req.body;
  const owner = req.user && req.user.id;

  try {
    if (!name) {
      return res.status(400).json({ error: "Repository name is required!" });
    }

    if (!owner || !mongoose.Types.ObjectId.isValid(owner)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const newRepository = new Repository({
      name,
      description,
      visibility,
      owner,
      content,
      issues,
    });

    const result = await newRepository.save();

    res.status(201).json({
      message: "Repository created!",
      repositoryID: result._id,
    });
  } catch (err) {
    console.error("Error during repository creation : ", err.message);
    res.status(500).send("Server error");
  }
}

function visibilityFilterFor(user) {
  if (user && user.id) {
    return { $or: [{ visibility: true }, { owner: user.id }] };
  }
  return { visibility: true };
}

function canViewRepo(repo, user) {
  if (!repo) return false;
  if (repo.visibility) return true;
  const ownerId = repo.owner && repo.owner._id ? repo.owner._id : repo.owner;
  return Boolean(user && user.id && String(ownerId) === String(user.id));
}

async function getAllRepositories(req, res) {
  try {
    const repositories = await Repository.find(visibilityFilterFor(req.user))
      .populate("owner", "username")
      .populate("issues");

    res.json(repositories);
  } catch (err) {
    console.error("Error during fetching repositories : ", err.message);
    res.status(500).send("Server error");
  }
}

async function fetchRepositoryById(req, res) {
  const { id } = req.params;
  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: "Repository not found!" });
    }

    const repository = await Repository.findById(id)
      .populate("owner", "username")
      .populate("issues");

    if (!canViewRepo(repository, req.user)) {
      return res.status(404).json({ error: "Repository not found!" });
    }

    res.json([repository]);
  } catch (err) {
    console.error("Error during fetching repository : ", err.message);
    res.status(500).send("Server error");
  }
}

async function fetchRepositoryByName(req, res) {
  const { name } = req.params;
  try {
    const repositories = await Repository.find({
      name,
      ...visibilityFilterFor(req.user),
    })
      .populate("owner", "username")
      .populate("issues");

    if (!repositories || repositories.length === 0) {
      return res.status(404).json({ error: "Repository not found!" });
    }

    res.json(repositories);
  } catch (err) {
    console.error("Error during fetching repository : ", err.message);
    res.status(500).send("Server error");
  }
}

async function fetchRepositoriesForCurrentUser(req, res) {
  const { userID } = req.params;

  try {
    if (!mongoose.Types.ObjectId.isValid(userID)) {
      return res.status(404).json({ error: "User Repositories not found!" });
    }

    const filter = { owner: userID };
    if (!req.user || String(req.user.id) !== String(userID)) {
      filter.visibility = true;
    }

    const repositories = await Repository.find(filter).populate("owner", "username");

    if (!repositories || repositories.length == 0) {
      return res.status(404).json({ error: "User Repositories not found!" });
    }
    res.json({ message: "Repositories found!", repositories });
  } catch (err) {
    console.error("Error during fetching user repositories : ", err.message);
    res.status(500).send("Server error");
  }
}

async function findOwnedRepo(id, userId) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return { status: 404, error: "Repository not found!" };
  }
  const repository = await Repository.findById(id);
  if (!repository) {
    return { status: 404, error: "Repository not found!" };
  }
  if (String(repository.owner) !== String(userId)) {
    if (!repository.visibility) {
      return { status: 404, error: "Repository not found!" };
    }
    return { status: 403, error: "Forbidden" };
  }
  return { repository };
}

async function updateRepositoryById(req, res) {
  const { id } = req.params;
  const { content, description } = req.body;

  try {
    const check = await findOwnedRepo(id, req.user.id);
    if (check.error) {
      return res.status(check.status).json({ error: check.error });
    }
    const { repository } = check;

    if (content !== undefined) {
      repository.content.push(content);
    }
    if (description !== undefined) {
      repository.description = description;
    }

    const updatedRepository = await repository.save();

    res.json({
      message: "Repository updated successfully!",
      repository: updatedRepository,
    });
  } catch (err) {
    console.error("Error during updating repository : ", err.message);
    res.status(500).send("Server error");
  }
}

async function toggleVisibilityById(req, res) {
  const { id } = req.params;

  try {
    const check = await findOwnedRepo(id, req.user.id);
    if (check.error) {
      return res.status(check.status).json({ error: check.error });
    }
    const { repository } = check;

    repository.visibility = !repository.visibility;

    const updatedRepository = await repository.save();

    res.json({
      message: "Repository visibility toggled successfully!",
      repository: updatedRepository,
    });
  } catch (err) {
    console.error("Error during toggling visibility : ", err.message);
    res.status(500).send("Server error");
  }
}

async function deleteRepositoryById(req, res) {
  const { id } = req.params;
  try {
    const check = await findOwnedRepo(id, req.user.id);
    if (check.error) {
      return res.status(check.status).json({ error: check.error });
    }

    await check.repository.deleteOne();
    res.json({ message: "Repository deleted successfully!" });
  } catch (err) {
    console.error("Error during deleting repository : ", err.message);
    res.status(500).send("Server error");
  }
}

module.exports = {
  createRepository,
  getAllRepositories,
  fetchRepositoryById,
  fetchRepositoryByName,
  fetchRepositoriesForCurrentUser,
  updateRepositoryById,
  toggleVisibilityById,
  deleteRepositoryById,
};
