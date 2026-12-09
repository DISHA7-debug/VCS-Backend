const mongoose = require("mongoose");
const Repository = require("../models/repoModel");
const User = require("../models/userModel");
const Issue = require("../models/issueModel");

async function createIssue(req, res) {
  const { title, description } = req.body;
  const repoId = req.params.id || req.body.repoId || req.body.repository;

  try {
    if (!repoId || !mongoose.Types.ObjectId.isValid(repoId)) {
      return res.status(400).json({ error: "Valid repository ID is required!" });
    }
    if (!title) {
      return res.status(400).json({ error: "Issue title is required!" });
    }

    const repo = await Repository.findById(repoId);
    if (
      !repo ||
      (!repo.visibility && String(repo.owner) !== String(req.user.id))
    ) {
      return res.status(404).json({ error: "Repository not found!" });
    }

    const issue = new Issue({
      title,
      description: description || "",
      repository: repo._id,
      author: req.user.id,
    });

    await issue.save();

    res.status(201).json(issue);
  } catch (err) {
    console.error("Error during issue creation : ", err.message);
    res.status(500).send("Server error");
  }
}

async function updateIssueById(req, res) {
  const { id } = req.params;
  const { title, description, status } = req.body;
  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const issue = await Issue.findById(id).populate(
      "repository",
      "owner visibility"
    );

    if (!issue || !issue.repository) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const isRepoOwner =
      String(issue.repository.owner) === String(req.user.id);
    const isAuthor =
      Boolean(issue.author) && String(issue.author) === String(req.user.id);

    if (!issue.repository.visibility && !isRepoOwner) {
      return res.status(404).json({ error: "Issue not found!" });
    }
    if (!isRepoOwner && !isAuthor) {
      return res.status(403).json({ error: "Forbidden" });
    }

    if (title !== undefined) issue.title = title;
    if (description !== undefined) issue.description = description;
    if (status !== undefined) issue.status = status;

    await issue.save();

    res.json({ message: "Issue updated", issue });
  } catch (err) {
    console.error("Error during issue updation : ", err.message);
    res.status(500).send("Server error");
  }
}

async function deleteIssueById(req, res) {
  const { id } = req.params;

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const issue = await Issue.findById(id).populate(
      "repository",
      "owner visibility"
    );

    if (!issue || !issue.repository) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const isRepoOwner =
      String(issue.repository.owner) === String(req.user.id);
    const isAuthor =
      Boolean(issue.author) && String(issue.author) === String(req.user.id);

    if (!issue.repository.visibility && !isRepoOwner) {
      return res.status(404).json({ error: "Issue not found!" });
    }
    if (!isRepoOwner && !isAuthor) {
      return res.status(403).json({ error: "Forbidden" });
    }

    await issue.deleteOne();
    res.json({ message: "Issue deleted" });
  } catch (err) {
    console.error("Error during issue deletion : ", err.message);
    res.status(500).send("Server error");
  }
}

async function getAllIssues(req, res) {
  try {
    const repoFilter =
      req.user && req.user.id
        ? { $or: [{ visibility: true }, { owner: req.user.id }] }
        : { visibility: true };

    const visibleRepos = await Repository.find(repoFilter).select("_id");
    const visibleRepoIds = visibleRepos.map((r) => r._id);

    const issues = await Issue.find({ repository: { $in: visibleRepoIds } });
    res.status(200).json(issues);
  } catch (err) {
    console.error("Error during issue fetching : ", err.message);
    res.status(500).send("Server error");
  }
}

async function getIssueById(req, res) {
  const { id } = req.params;
  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const issue = await Issue.findById(id).populate(
      "repository",
      "visibility owner"
    );

    if (!issue || !issue.repository) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    const isOwner =
      req.user &&
      req.user.id &&
      String(issue.repository.owner) === String(req.user.id);
    if (!issue.repository.visibility && !isOwner) {
      return res.status(404).json({ error: "Issue not found!" });
    }

    res.json(issue);
  } catch (err) {
    console.error("Error during issue fetching : ", err.message);
    res.status(500).send("Server error");
  }
}

module.exports = {
  createIssue,
  updateIssueById,
  deleteIssueById,
  getAllIssues,
  getIssueById,
};
